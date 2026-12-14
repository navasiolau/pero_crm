import { Prisma, type PrismaClient } from "@prisma/client";
import { historicalByn } from "@/lib/history-byn";
import { ADMIN_ROLES, hasAnyRole } from "@/lib/roles";
import type { FinanceWorkspaceActor } from "./project-refs";
import type { ExpenseProduct, LaborDetail, LaborKind, ProjectExpenseRow } from "./contracts";

const labels: Record<LaborKind, string> = {
  PIECE: "Сдельные работы", ENGINEERING: "Проектирование", ASSEMBLY: "Сборка",
  INSTALLATION: "Монтаж", OTHER: "Прочие начисления",
};
const schemes = new Map<string, LaborKind>([
  ["PIECE", "PIECE"], ["PERCENT_PROJECT", "ENGINEERING"], ["PRODUCT_ENGINEERING", "ENGINEERING"],
  ["PRODUCT_PERCENT_ENGINEERING", "ENGINEERING"], ["PRODUCT_PERCENT_ASSEMBLY", "ASSEMBLY"],
  ["PRODUCT_PERCENT_INSTALLATION", "INSTALLATION"],
]);

const productSelect = { id: true, number: true, projectId: true, deletedAt: true } as const;
export const workCostSelect = {
  id: true, projectId: true, title: true, priceSnapshot: true, unitSnapshot: true,
  product: { select: productSelect },
} satisfies Prisma.WorkSelect;
type WorkRef = Prisma.WorkGetPayload<{ select: typeof workCostSelect }>;
type ProductRef = Prisma.ProductGetPayload<{ select: typeof productSelect }>;
type Reader = Pick<PrismaClient, "payrollEntry" | "productStageSettlement" | "productPercentageCompletion">;

export function detailedCostsAllowed(actor?: FinanceWorkspaceActor) {
  return !!actor && hasAnyRole(actor.roles, ADMIN_ROLES);
}

/** Денежное обязательство берём из единственного снимка, а привязку проверяем в проекте. */
export async function readLaborCosts(db: Reader, projectId: string, works: WorkRef[], actor?: FinanceWorkspaceActor, productId?: string) {
  const detailed = detailedCostsAllowed(actor);
  const workIndex = new Map(works.map(work => [work.id, work]));
  const [entries, settlements, completions] = await Promise.all([
    db.payrollEntry.findMany({
      where: {
        ...(productId ? { AND: [{ OR: [
          { productId }, { task: { productId } }, { workId: { in: [...workIndex.keys()] } },
          { task: { workId: { in: [...workIndex.keys()] } } },
        ] }] } : {}),
        scheme: { not: "PERCENT_TURNOVER" },
        settlementShareId: null, percentageCompletionShareId: null, percentageAdjustmentId: null,
        OR: [{ projectId }, { projectId: null, OR: [
          { product: { projectId } },
          { productId: null, task: { projectId } },
          { productId: null, taskId: null, workId: { in: [...workIndex.keys()] } },
        ] }],
      },
      select: {
        amount: true, currency: true, bynAmount: true, id: detailed, createdAt: detailed,
        scheme: detailed, comment: detailed, compensatesId: detailed, workId: detailed,
        product: detailed && { select: productSelect },
        user: detailed && { select: { name: true } },
        task: { select: { projectId: true, title: detailed, workId: detailed, quantity: detailed,
          product: detailed && { select: productSelect } } },
      },
    }),
    db.productStageSettlement.findMany({
      where: { projectId, productId },
      select: {
        bynAmount: true, id: detailed, closedAt: detailed, ratePercentSnapshot: detailed,
        priceSnapshot: detailed, productCurrency: detailed, product: detailed && { select: productSelect },
        pool: detailed && { select: { kind: true } },
        shares: detailed && { select: { userNameSnapshot: true, workTitleSnapshot: true, bynAmount: true } },
      },
    }),
    db.productPercentageCompletion.findMany({
      where: { productId, product: { projectId }, state: "SETTLED" },
      select: {
        bynAmount: true, id: detailed, kind: detailed, completedAt: detailed, settledAt: detailed,
        ratePercentSnapshot: detailed, quantitySnapshot: detailed, priceSnapshot: detailed,
        totalSnapshot: detailed, calculationVersion: detailed, productCurrency: detailed,
        product: detailed && { select: productSelect },
        shares: { select: { userNameSnapshot: detailed, bynAmount: detailed, adjustments: { select: {
          delta: true, id: detailed, createdAt: detailed, ratePercent: detailed, quantity: detailed, unitPrice: detailed,
        } } } },
      },
    }),
  ]);

  const rows: ProjectExpenseRow[] = [];
  let total: Prisma.Decimal | null = new Prisma.Decimal(0);
  function productRef(product?: ProductRef | null): ExpenseProduct | null {
    if (!product || product.projectId !== projectId) return null;
    return { id: product.id, number: product.number, ...(product.deletedAt ? { archived: true } : {}) };
  }
  function record(amount: Prisma.Decimal | null, source: ProjectExpenseRow["source"], id: string,
    date: Date, detail: () => LaborDetail, comment: string | null = null) {
    total = total === null || amount === null ? null : total.plus(amount);
    if (!detailed) return;
    const labor = detail();
    rows.push({ id: source + ":" + id, source, sourceId: id, date: date.toISOString(), labor,
      article: { key: "labor:" + labor.kind, label: labels[labor.kind] },
      bynAmount: amount?.toNumber() ?? null, comment, createdByName: null, payment: null, stock: null });
  }
  for (const entry of entries) {
    const amount = historicalByn(entry);
    record(amount, entry.compensatesId ? "COMPENSATION" : "PAYROLL", entry.id, entry.createdAt, () => {
      const task = entry.task?.projectId === projectId ? entry.task : null;
      const work = workIndex.get(entry.workId ?? task?.workId ?? "");
      const kind = schemes.get(entry.scheme) ?? "OTHER";
      const linked = [entry.product, task?.product, work?.product].filter(Boolean);
      const product = linked.every(item => item?.id === linked[0]?.id) ? productRef(linked[0]) : null;
      return { kind, product, title: task?.title ?? work?.title ?? labels[kind],
        recipients: [{ name: entry.user.name, bynAmount: amount?.toNumber() ?? null }],
        quantity: task?.quantity?.toString(), unit: work?.unitSnapshot ?? undefined,
        unitPrice: work?.priceSnapshot?.toString(), currency: entry.currency,
        originalId: entry.compensatesId ?? undefined };
    }, entry.comment);
  }
  // Доли входят в полный снимок, включая исторический остаток округления без PayrollEntry.
  for (const item of settlements) {
    record(item.bynAmount, "PERCENTAGE", "settlement:" + item.id, item.closedAt, () => ({
      kind: item.pool.kind, product: productRef(item.product), title: labels[item.pool.kind],
      rate: item.ratePercentSnapshot.toString(), basis: item.priceSnapshot.toString(), currency: item.productCurrency,
      recipients: item.shares.map(share => ({ name: share.userNameSnapshot, work: share.workTitleSnapshot,
        bynAmount: share.bynAmount.toNumber() })),
    }));
  }
  for (const item of completions) {
    const unitBasis = item.calculationVersion === 1 || (item.calculationVersion >= 3 && item.kind === "ENGINEERING");
    record(item.bynAmount, "PERCENTAGE", "completion:" + item.id, item.settledAt ?? item.completedAt, () => ({
      kind: item.kind, product: productRef(item.product), title: labels[item.kind],
      quantity: item.quantitySnapshot?.toString(), unitPrice: item.priceSnapshot?.toString(),
      rate: item.ratePercentSnapshot?.toString(), currency: item.productCurrency,
      basis: (unitBasis ? item.priceSnapshot : item.totalSnapshot)?.toString(),
      recipients: item.shares.map(share => ({ name: share.userNameSnapshot, bynAmount: share.bynAmount?.toNumber() ?? null })),
    }));
    for (const share of item.shares) for (const adjustment of share.adjustments) {
      record(adjustment.delta, "ADJUSTMENT", adjustment.id, adjustment.createdAt, () => ({
        kind: item.kind, product: productRef(item.product), title: labels[item.kind],
        originalId: "completion:" + item.id, currency: "BYN", rate: adjustment.ratePercent.toString(),
        quantity: String(adjustment.quantity), unitPrice: adjustment.unitPrice.toString(),
        basis: adjustment.unitPrice.mul(item.kind === "ENGINEERING" ? 1 : adjustment.quantity).toString(),
        recipients: [{ name: share.userNameSnapshot, bynAmount: adjustment.delta.toNumber() }],
      }));
    }
  }
  return { total: total?.toNumber() ?? null, rows };
}
