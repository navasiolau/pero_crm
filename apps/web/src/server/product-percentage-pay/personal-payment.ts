import { Prisma, type ProductPercentageKind, type Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ProductPercentageOwnMemberView } from "@/lib/product-percentage-view";
import { singleProductPercentagePreview } from "@/lib/single-product-percentage-ui";
import { productVisibilityWhere, resolveVisibilityActor } from "@/server/access/visibility";
import { readOwnPercentageAccruals } from "@/server/payroll/product-accruals";
import { isPermanentUnassignedCompletion } from "./skip-reason";
import { PERCENTAGE_REACHED_STATUSES, PERCENTAGE_STAGE_KINDS, PERCENTAGE_STAGE_POLICY } from "./stage-policy";

type Actor = { id: string; roles: Role[] };

const assigneeSelect = { select: { name: true, active: true, roles: true } } as const;
export const percentageReachedHistory = {
  where: { OR: [
    { fromStatus: { in: PERCENTAGE_REACHED_STATUSES.ENGINEERING } },
    { toStatus: { in: PERCENTAGE_REACHED_STATUSES.ENGINEERING } },
  ] },
  select: { fromStatus: true, toStatus: true },
} satisfies Prisma.ProductStatusHistoryFindManyArgs;

const personalPaymentSelect = {
  id: true,
  projectId: true,
  status: true,
  expectedPrice: true,
  quantity: true,
  project: { select: { currency: true } },
  engineerId: true,
  engineer: assigneeSelect,
  assemblerId: true,
  assembler: assigneeSelect,
  mounterId: true,
  mounter: assigneeSelect,
  percentageConfigs: { select: { kind: true, ratePercent: true } },
  percentageCompletions: { select: { kind: true, state: true, reason: true } },
  stagePayPools: { where: { kind: "ENGINEERING" }, select: { state: true } },
  statusHistory: percentageReachedHistory,
} satisfies Prisma.ProductSelect;

type PersonalPaymentProduct = Prisma.ProductGetPayload<{ select: typeof personalPaymentSelect }>;

function currentRecipient(actor: Actor, product: PersonalPaymentProduct, kind: ProductPercentageKind) {
  const { assignment, recipient, role } = PERCENTAGE_STAGE_POLICY[kind];
  const assignee = product[recipient];
  return product[assignment] === actor.id && assignee?.active &&
    actor.roles.includes(role) && assignee.roles.includes(role) ? assignee : null;
}

function canPreviewPercentage(product: PersonalPaymentProduct, kind: ProductPercentageKind) {
  if (product.status === "DONE" || product.project.currency !== "BYN") return false;
  if (kind === "ENGINEERING" && product.stagePayPools.some(pool => pool.state === "SETTLED" || pool.state === "LEGACY_PROTECTED"))
    return false;
  const completion = product.percentageCompletions.find(item => item.kind === kind);
  if (completion) return completion.state === "SKIPPED_ONCE" && !isPermanentUnassignedCompletion(completion);
  const reached = PERCENTAGE_REACHED_STATUSES[kind];
  return !reached.includes(product.status) && !product.statusHistory?.some(
    transition => reached.some(status => status === transition.fromStatus || status === transition.toStatus),
  );
}

/** У прежнего получателя остаётся собственное начисление в карточке. Доска проверяет текущее назначение. */
export function personalProductPercentage(
  actor: Actor,
  product: PersonalPaymentProduct,
  kind: ProductPercentageKind,
  accrual: ProductPercentageOwnMemberView | undefined,
  currentAssignmentOnly = false,
): ProductPercentageOwnMemberView | null {
  const assignee = currentRecipient(actor, product, kind);
  if (currentAssignmentOnly && !assignee) return null;
  if (accrual) return accrual.amount === null ? null : accrual;
  if (!assignee || !canPreviewPercentage(product, kind)) return null;
  const config = product.percentageConfigs.find(item => item.kind === kind);
  const amount = singleProductPercentagePreview({
    state: "DRAFT",
    kind,
    version: 4,
    unitPrice: product.expectedPrice?.toString() ?? null,
    quantity: product.quantity,
    rate: config?.ratePercent?.toString() ?? null,
    frozenTotal: null,
  });
  return amount === null ? null : { userId: actor.id, name: assignee.name, amount };
}

type Reader = Pick<Prisma.TransactionClient, "product" | "task" | "productPercentageParticipant" | "payrollEntry">;

export async function getOwnProductPercentageTotals(actor: Actor, productIds: readonly string[], db: Reader = prisma) {
  const result = new Map<string, string>();
  const kinds = PERCENTAGE_STAGE_KINDS.filter(kind => actor.roles.includes(PERCENTAGE_STAGE_POLICY[kind].role));
  if (!productIds.length || !kinds.length) return result;

  const visibilityActor = await resolveVisibilityActor(db, actor);
  const products = await db.product.findMany({
    where: { AND: [
      productVisibilityWhere(visibilityActor),
      { id: { in: [...productIds] }, OR: kinds.map(kind => {
        const { assignment, recipient, role } = PERCENTAGE_STAGE_POLICY[kind];
        return { [assignment]: actor.id, [recipient]: { active: true, roles: { hasSome: [role] } } };
      }) },
    ] },
    select: personalPaymentSelect,
  });
  const accruals = await readOwnPercentageAccruals(db, actor.id, products);
  for (const product of products) {
    let total: Prisma.Decimal | null = null;
    for (const kind of kinds) {
      const amount = personalProductPercentage(actor, product, kind, accruals.get(product.id)?.get(kind), true)?.amount;
      if (amount != null) total = (total ?? new Prisma.Decimal(0)).plus(amount);
    }
    if (total !== null) result.set(product.id, total.toFixed(2));
  }
  return result;
}
