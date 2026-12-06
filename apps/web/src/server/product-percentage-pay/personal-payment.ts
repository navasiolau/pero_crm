import { Prisma, type ProductPercentageKind, type Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ProductPercentageOwnMemberView } from "@/lib/product-percentage-view";
import { singleProductPercentagePreview } from "@/lib/single-product-percentage-ui";
import { productVisibilityWhere, resolveVisibilityActor } from "@/server/access/visibility";
import { readOwnPercentageAccruals, readPostedPercentageStages } from "@/server/payroll/product-accruals";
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
  percentageCompletions: { select: { kind: true, state: true, reason: true, recipientId: true,
    shares: { select: { id: true }, take: 1 } } },
  stagePayPools: { where: { kind: "ENGINEERING" }, select: { state: true } },
  statusHistory: percentageReachedHistory,
} satisfies Prisma.ProductSelect;

type PersonalPaymentProduct = Prisma.ProductGetPayload<{ select: typeof personalPaymentSelect }>;
type Completion = PersonalPaymentProduct["percentageCompletions"][number];
type PayrollReader = Pick<Prisma.TransactionClient, "payrollEntry">;
type PersonalAmount = ProductPercentageOwnMemberView & { amount: string };

function currentRecipient(actor: Actor, product: PersonalPaymentProduct, kind: ProductPercentageKind) {
  const { assignment, recipient, role } = PERCENTAGE_STAGE_POLICY[kind];
  const assignee = product[recipient];
  return product[assignment] === actor.id && assignee?.active &&
    actor.roles.includes(role) && assignee.roles.includes(role) ? assignee : null;
}

function isUnattributedLegacyCompletion(completion: Completion) {
  return completion.state === "LEGACY_PROTECTED" && completion.recipientId === null && completion.shares.length === 0;
}

function canPreviewPercentage(product: PersonalPaymentProduct, kind: ProductPercentageKind, posted: boolean) {
  if (product.status === "DONE" || product.project.currency !== "BYN") return false;
  if (kind === "ENGINEERING" && product.stagePayPools.some(pool => pool.state === "SETTLED" || pool.state === "LEGACY_PROTECTED"))
    return false;
  const completion = product.percentageCompletions.find(item => item.kind === kind);
  if (completion) {
    // Миграция ставила отметку по одному факту перехода. Проверяем, есть ли оплата за этим этапом.
    if (isUnattributedLegacyCompletion(completion)) return !posted;
    return completion.state === "SKIPPED_ONCE" && !isPermanentUnassignedCompletion(completion);
  }
  const reached = PERCENTAGE_REACHED_STATUSES[kind];
  return !reached.includes(product.status) && !product.statusHistory?.some(
    transition => reached.some(status => status === transition.fromStatus || status === transition.toStatus),
  );
}

/** У прежнего получателя остаётся собственное начисление в карточке. Доска проверяет текущее назначение. */
function personalProductPercentage(
  actor: Actor,
  product: PersonalPaymentProduct,
  kind: ProductPercentageKind,
  accrual: ProductPercentageOwnMemberView | undefined,
  posted: boolean,
  currentAssignmentOnly: boolean,
): PersonalAmount | null {
  const assignee = currentRecipient(actor, product, kind);
  if (currentAssignmentOnly && !assignee) return null;
  if (accrual) return accrual.amount === null ? null : { ...accrual, amount: accrual.amount };
  if (!assignee || !canPreviewPercentage(product, kind, posted)) return null;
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

export async function readPersonalProductPercentages(
  db: PayrollReader,
  actor: Actor,
  products: readonly PersonalPaymentProduct[],
  currentAssignmentOnly = false,
) {
  const legacyProducts = products.filter(product => product.status !== "DONE" && product.project.currency === "BYN" &&
    product.percentageCompletions.some(completion => isUnattributedLegacyCompletion(completion) &&
      currentRecipient(actor, product, completion.kind)));
  const [accruals, postedStages] = await Promise.all([
    readOwnPercentageAccruals(db, actor.id, products),
    readPostedPercentageStages(db, legacyProducts),
  ]);
  const result = new Map<string, Map<ProductPercentageKind, PersonalAmount>>();
  for (const product of products) {
    const amounts = new Map<ProductPercentageKind, PersonalAmount>();
    for (const kind of PERCENTAGE_STAGE_KINDS) {
      const member = personalProductPercentage(actor, product, kind, accruals.get(product.id)?.get(kind),
        postedStages.get(product.id)?.has(kind) ?? false, currentAssignmentOnly);
      if (member) amounts.set(kind, member);
    }
    if (amounts.size) result.set(product.id, amounts);
  }
  return result;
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
  const personal = await readPersonalProductPercentages(db, actor, products, true);
  for (const [productId, members] of personal) {
    const total = [...members.values()].reduce((sum, member) => sum.plus(member.amount), new Prisma.Decimal(0));
    result.set(productId, total.toFixed(2));
  }
  return result;
}
