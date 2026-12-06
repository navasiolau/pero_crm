import { Prisma, type ProductPercentageKind } from "@prisma/client";
import { historicalByn } from "@/lib/history-byn";
import type { ProductPercentageOwnMemberView } from "@/lib/product-percentage-view";
import { PERCENTAGE_STAGE_POLICY } from "@/server/product-percentage-pay/stage-policy";

type Reader = Pick<Prisma.TransactionClient, "payrollEntry">;
type ProductIdentity = { id: string; projectId: string };
const moneySelect = { amount: true, bynAmount: true, currency: true } as const;
type Accrual = Prisma.PayrollEntryGetPayload<{ select: typeof moneySelect }>;

function totalAccrualByn(rows: readonly Accrual[]): string | null {
  if (!rows.length) return null;
  let total = new Prisma.Decimal(0);
  for (const row of rows) {
    const amount = historicalByn(row);
    if (amount === null) return null;
    total = total.plus(amount);
  }
  return total.toFixed(2);
}

const kindByScheme = new Map<string, ProductPercentageKind>([
  [PERCENTAGE_STAGE_POLICY.ENGINEERING.scheme, "ENGINEERING"],
  [PERCENTAGE_STAGE_POLICY.ASSEMBLY.scheme, "ASSEMBLY"],
  [PERCENTAGE_STAGE_POLICY.INSTALLATION.scheme, "INSTALLATION"],
  ["PERCENT_PROJECT", "ENGINEERING"],
]);

/** Учитываем проведённые начисления и их знаковые корректировки по получателю и изделию. */
export async function readOwnPercentageAccruals(db: Reader, userId: string, products: readonly ProductIdentity[]) {
  const result = new Map<string, Map<ProductPercentageKind, ProductPercentageOwnMemberView>>();
  if (!products.length) return result;
  const projectByProduct = new Map(products.map(product => [product.id, product.projectId]));
  const scope = {
    productId: { in: [...projectByProduct.keys()] },
    projectId: { in: [...new Set(projectByProduct.values())] },
  };
  const legacyShare = { userId, settlement: scope };
  const shareSelect = {
    select: { settlement: { select: { productId: true, projectId: true, pool: { select: { kind: true } } } } },
  } as const;
  const entries = await db.payrollEntry.findMany({
    where: { userId, OR: [
      { ...scope, scheme: { in: [...kindByScheme.keys()] } },
      { settlementShare: legacyShare },
      { compensates: { userId, settlementShare: legacyShare } },
    ] },
    select: {
      ...moneySelect, productId: true, projectId: true, scheme: true, user: { select: { name: true } },
      settlementShare: shareSelect,
      compensates: { select: { settlementShare: shareSelect } },
    },
  });
  const byProduct = new Map<string, Map<ProductPercentageKind, typeof entries>>();
  for (const entry of entries) {
    const settlement = (entry.settlementShare ?? entry.compensates?.settlementShare)?.settlement;
    const productId = settlement?.productId ?? entry.productId;
    const projectId = settlement?.projectId ?? entry.projectId;
    const kind = settlement?.pool.kind ?? kindByScheme.get(entry.scheme);
    if (!kind || !productId || !projectId || projectByProduct.get(productId) !== projectId) continue;
    const byKind = byProduct.get(productId) ?? new Map<ProductPercentageKind, typeof entries>();
    byProduct.set(productId, byKind);
    const group = byKind.get(kind);
    if (group) group.push(entry);
    else byKind.set(kind, [entry]);
  }
  for (const [productId, byKind] of byProduct) {
    const amounts = new Map<ProductPercentageKind, ProductPercentageOwnMemberView>();
    for (const [kind, rows] of byKind) {
      // Наличие начисления важно даже без сохранённого BYN-эквивалента.
      amounts.set(kind, { userId, name: rows[0].user.name, amount: totalAccrualByn(rows) });
    }
    result.set(productId, amounts);
  }
  return result;
}

/** Для исторических отметок достаточно знать, есть ли запись оплаты этапа. */
export async function readPostedPercentageStages(db: Reader, products: readonly ProductIdentity[]) {
  const result = new Map<string, Set<ProductPercentageKind>>();
  if (!products.length) return result;
  const projectByProduct = new Map(products.map(product => [product.id, product.projectId]));
  const entries = await db.payrollEntry.findMany({
    where: { OR: [
      { productId: { in: [...projectByProduct.keys()] }, scheme: { in: [...kindByScheme.keys()] } },
      { projectId: { in: [...new Set(projectByProduct.values())] }, scheme: "PERCENT_PROJECT" },
    ] },
    select: { productId: true, projectId: true, scheme: true },
  });
  const projectPercentages = new Set<string>();
  const record = (productId: string, kind: ProductPercentageKind) => {
    const kinds = result.get(productId) ?? new Set<ProductPercentageKind>();
    kinds.add(kind);
    result.set(productId, kinds);
  };
  for (const { productId, projectId, scheme } of entries) {
    if (scheme === "PERCENT_PROJECT" && projectId) projectPercentages.add(projectId);
    if (!productId || !projectByProduct.has(productId)) continue;
    if (projectId !== null && projectByProduct.get(productId) !== projectId) continue;
    const kind = kindByScheme.get(scheme);
    if (kind) record(productId, kind);
  }
  for (const product of products) {
    if (projectPercentages.has(product.projectId)) record(product.id, "ENGINEERING");
  }
  return result;
}

export async function readOwnTaskAccruals(db: Reader, userId: string, product: ProductIdentity, taskIds: string[]) {
  const byTask = new Map<string, Accrual[]>();
  if (!taskIds.length) return new Map<string, string | null>();
  const entries = await db.payrollEntry.findMany({
    where: { userId, scheme: "PIECE", taskId: { in: taskIds }, AND: [
      { OR: [{ productId: product.id }, { productId: null }] },
      { OR: [{ projectId: product.projectId }, { projectId: null }] },
    ] },
    select: { ...moneySelect, taskId: true },
  });
  for (const entry of entries) {
    if (!entry.taskId) continue;
    const group = byTask.get(entry.taskId);
    if (group) group.push(entry);
    else byTask.set(entry.taskId, [entry]);
  }
  return new Map([...byTask].map(([taskId, rows]) => [taskId, totalAccrualByn(rows)]));
}
