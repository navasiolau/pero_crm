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

/** Учитываем проведённые начисления и их знаковые корректировки по получателю. */
export async function readOwnPercentageAccruals(db: Reader, userId: string, product: ProductIdentity) {
  const legacyShare = { userId, settlement: { productId: product.id, projectId: product.projectId } };
  const shareSelect = { select: { settlement: { select: { pool: { select: { kind: true } } } } } } as const;
  const entries = await db.payrollEntry.findMany({
    where: { userId, OR: [
      { productId: product.id, projectId: product.projectId, scheme: { in: [...kindByScheme.keys()] } },
      { settlementShare: legacyShare },
      { compensates: { userId, settlementShare: legacyShare } },
    ] },
    select: {
      ...moneySelect, scheme: true, user: { select: { name: true } },
      settlementShare: shareSelect,
      compensates: { select: { settlementShare: shareSelect } },
    },
  });
  const byKind = new Map<ProductPercentageKind, typeof entries>();
  for (const entry of entries) {
    const share = entry.settlementShare ?? entry.compensates?.settlementShare;
    const kind = share?.settlement.pool.kind ?? kindByScheme.get(entry.scheme);
    if (!kind) continue;
    const group = byKind.get(kind);
    if (group) group.push(entry);
    else byKind.set(kind, [entry]);
  }
  const result = new Map<ProductPercentageKind, ProductPercentageOwnMemberView>();
  for (const [kind, rows] of byKind) {
    // Наличие начисления важно даже без сохранённого BYN-эквивалента.
    result.set(kind, { userId, name: rows[0].user.name, amount: totalAccrualByn(rows) });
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
