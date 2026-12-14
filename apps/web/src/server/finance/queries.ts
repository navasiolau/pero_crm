import { cashMovementDelta } from "@/lib/cash-ledger";
import { activePayoutWhere } from "@/server/payroll/active-records";
import {activePaymentWhere} from '@/server/payments/active-records';
import {activeStockMovementWhere} from '@/server/warehouse/active-records';
import { projectTotal as calculateProjectTotal } from "@/lib/product-quantity";
import { prisma } from "@/lib/prisma";
import { Prisma,type PrismaClient } from "@prisma/client";

import { readLaborCosts, workCostSelect, detailedCostsAllowed } from "./labor-costs";
import type { FinanceWorkspaceActor } from "./project-refs";
import type { ExpenseProduct, ProjectExpenseRow } from "./contracts";
import { sumByn, subtractByn, BYN_UNAVAILABLE_REASON } from "@/lib/history-byn";
import { summarizeProjectExpenses, type ProjectExpenseFacts, type ExpenseBreakdownRow } from "./project-expense-facts";
import { markDefaultCashAccount, readDefaultCashAccount } from "./default-cash-core";

// ─── Финансы (§11): кассы, статьи расходов, экономика проекта ───────────────
// Раздел доступен администратору, директору и бухгалтеру (middleware + requireFinance).

export type CashAccountView = {
  id: string;
  name: string;
  currency: string;
  comment: string | null;
  active: boolean;
  isDefault?: boolean;
  balance: number; // приходы − расходы по кассе, в валюте кассы
};

// Кассы с балансами. Операция по кассе всегда в валюте кассы (правило
// внесения), поэтому баланс — просто сумма приходов минус расходы.
export async function listCashAccounts(database: Pick<PrismaClient, "cashAccount" | "payment" | "payout" | "orgSetting"> = prisma): Promise<CashAccountView[]> {
  const [accounts, grouped, payouts, setting] = await Promise.all([
    database.cashAccount.findMany({ orderBy: { createdAt: "asc" } }),
    database.payment.groupBy({
      where: activePaymentWhere,
      by: ["cashAccountId", "direction"],
      _sum: { amount: true },
    }),
    database.payout.groupBy({ by: ["cashAccountId"], where: { ...activePayoutWhere, cashAccountId: { not: null } }, _sum: { cashAmount: true } }),
    readDefaultCashAccount(database),
  ]);
  const sums = new Map<string, Prisma.Decimal>();
  for (const row of grouped) {
    if (!row.cashAccountId) continue;

    sums.set(
      row.cashAccountId,
      (sums.get(row.cashAccountId) ?? new Prisma.Decimal(0)).plus(cashMovementDelta(row.direction,row._sum.amount ?? 0)),
    );
  }
  for (const row of payouts) {
    if (!row.cashAccountId) continue;
    sums.set(row.cashAccountId, (sums.get(row.cashAccountId) ?? new Prisma.Decimal(0)).plus(cashMovementDelta("EXPENSE",row._sum.cashAmount ?? 0)));
  }
  return markDefaultCashAccount(accounts, setting.accountId).map((account) => ({
    id: account.id,
    name: account.name,
    currency: account.currency,
    comment: account.comment,
    active: account.active,
    isDefault: account.isDefault,
    balance: (sums.get(account.id) ?? new Prisma.Decimal(0)).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP).toNumber(),
  }));
}

export type ExpenseArticleView = {
  id: string;
  code: number;
  name: string;
  comment: string | null;
  active: boolean;
};

export async function listExpenseArticles(): Promise<ExpenseArticleView[]> {
  const articles = await prisma.expenseArticle.findMany({
    orderBy: { code: "asc" },
  });
  return articles.map((article) => ({
    id: article.id,
    code: article.code,
    name: article.name,
    comment: article.comment,
    active: article.active,
  }));
}

export type ProjectEconomics = {
  actualTotal?: number | null;
  details?: { products: ExpenseProduct[]; accruals: ProjectExpenseRow[] };
  currency: string;
  unavailableReason: string | null;
  expectedPrice: number | null;
  paidTotal: number | null; // приходы, в валюте проекта
  expensesTotal: number | null; // расходы (статьи + материалы склада), в валюте проекта
  payrollTotal: number | null; // ЗП по проекту (начисления), в валюте проекта
  margin: number | null; // paidTotal − expensesTotal − payrollTotal
  marginAtFullPrice: number | null; // expectedPrice − расходы − ЗП
  expenseBreakdown: ExpenseBreakdownRow[]; // по статьям + ЗП + материалы
};

// Внутренняя экономика использует только сохранённые BYN-эквиваленты.
// Полные процентные снимки заменяют связанные начисления, а не дополняют их.
// Историческая неизвестность не пересчитывается сегодняшним курсом.
export async function getProjectEconomics(
  projectId: string,
  database:Pick<PrismaClient,"project"|"payment"|"payrollEntry"|"stockMovement"|"productStageSettlement"|"productPercentageCompletion">=prisma,
  facts?: ProjectExpenseFacts,
  actor?: FinanceWorkspaceActor,
): Promise<ProjectEconomics | null> {
  const project = await database.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      currency: true,
      delivery: true,
      unloading: true,
      installation: true,
      servicesTotal: true,
      proposalRoundingAdjustment: true,
      products: { where: { deletedAt: null }, orderBy: { suffixInt: "asc" },
        select: { id: true, number: true, expectedPrice: true, quantity: true } },
      works: { select: workCostSelect },
    },
  });
  if (!project) return null;
  const currency = "BYN";

  const [payments, labor, stockMovements] = await Promise.all([
    facts ? Promise.resolve(facts.payments) : database.payment.findMany({
      where: { ...activePaymentWhere, projectId },
      select: {
        direction: true,
        logisticsAllocationId: true,
        bynAmount: true,
        expenseArticle: { select: { id: true, name: true } },
      },
    }),
    readLaborCosts(database, projectId, project.works ?? [], actor),
    // Списания материалов со склада (§12): цены хранятся в BYN (totalByn),
    // привязка — к изделиям этого проекта
    facts ? Promise.resolve(facts.stockMovements) : database.stockMovement.findMany({
      where: { ...activeStockMovementWhere, product: { projectId }, type: { in: ["EXPENSE", "RETURN"] } },
      select: { type: true, totalByn: true },
    }),
  ]);

  const { paidTotal, expensesTotal, expenseBreakdown } = summarizeProjectExpenses({ payments, stockMovements });

  const payrollTotal = labor.total;
  const actualTotal = sumByn([expensesTotal, payrollTotal]);
  const round = (value: number) => new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  // Ожидаемая цена = Σ цен изделий + доставка/выгрузка/монтаж проекта
  const expectedRaw =
    calculateProjectTotal(project.products, project);
  const expectedPrice = project.currency === "BYN" && project.products.every(product => product.expectedPrice !== null) ? round(expectedRaw) : null;

  if (payrollTotal === null || payrollTotal !== 0) {
    expenseBreakdown.unshift({ key: "payroll", label: "Зарплата", amount: payrollTotal });
  }

  return {
    currency,
    unavailableReason: paidTotal === null || payrollTotal === null || expensesTotal === null || project.currency !== "BYN" ? BYN_UNAVAILABLE_REASON : null,
    expectedPrice,
    paidTotal,
    expensesTotal,
    payrollTotal,
    actualTotal,
    ...(detailedCostsAllowed(actor) ? { details: {
      products: project.products.map(({ id, number }) => ({ id, number })), accruals: labor.rows,
    } } : {}),
    margin: subtractByn(paidTotal, actualTotal),
    marginAtFullPrice:
      expectedPrice === null
        ? null
        : subtractByn(expectedPrice, actualTotal),
    expenseBreakdown,
  };
}
