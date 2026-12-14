import type { PrismaClient } from "@prisma/client";
import { productLineTotal } from "@/lib/product-quantity";
import { subtractByn } from "@/lib/history-byn";
import { costArticles, costReport, expenseProduct } from "./cost-report";
import { detailedCostsAllowed, readLaborCosts, workCostSelect } from "./labor-costs";
import { loadProjectStockExpenses, projectExpenseRows } from "./project-expenses";
import type { FinanceWorkspaceActor } from "./project-refs";

type Reader = Pick<PrismaClient, "product" | "work" | "stockMovement" | "payrollEntry" | "productStageSettlement" | "productPercentageCompletion" | "user">;

export async function getProductCosts(actor: FinanceWorkspaceActor, productId: string, db: Reader) {
  if (!detailedCostsAllowed(actor)) return null;
  const product = await db.product.findFirst({
    where: { id: productId, deletedAt: null, project: { deletedAt: null } },
    select: { id: true, number: true, projectId: true, quantity: true, expectedPrice: true,
      project: { select: { currency: true } } },
  });
  if (!product) return null;
  const { projectId } = product;
  const [labor, movements] = await Promise.all([
    db.work.findMany({ where: { projectId, productId }, select: workCostSelect })
      .then(works => readLaborCosts(db, projectId, works, actor, productId)),
    loadProjectStockExpenses(actor, projectId, db, productId),
  ]);
  const ids = [...new Set(movements.flatMap(row => row.createdById ? [row.createdById] : []))];
  const authors = ids.length ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const stock = projectExpenseRows([], movements, new Map(authors.map(row => [row.id, row.name])));
  const rows = [...stock, ...labor.rows].filter(row => expenseProduct(row)?.id === productId)
    .sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  const price = product.project.currency === "BYN" && product.expectedPrice !== null
    ? Number(productLineTotal(product.expectedPrice, product.quantity)) : null;
  const actual = costReport([], rows).total.TOTAL;
  return { price, quantity: product.quantity, actual, balance: subtractByn(price, actual), articles: costArticles(rows), rows };
}

export type ProductCosts = NonNullable<Awaited<ReturnType<typeof getProductCosts>>>;
