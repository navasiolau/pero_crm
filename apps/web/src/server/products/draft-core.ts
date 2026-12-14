import { writeChangeLogInTransaction } from "@/server/changelog/writer";
import type { Prisma, ProductStatus, ProjectStage } from "@prisma/client";
import { isActiveProjectStage } from "@/lib/stages";
import { isPreContractProjectStage } from "@/lib/product-drafts";
import type { DomainActor } from "@/server/projects/core";
import { automationJournalContext, productJournalContext } from "@/server/projects/journal";

const SERVICE_STAGES = ["REFUSED"];
// Архивный ESTIMATE в истории отказа остаётся этапом до договора.
const ORDINARY_STAGES = ["LEAD", "ESTIMATE", "CONTRACT", "IN_WORK", "DONE"];

/** Вызывается после lockProjectRow: отказ не теряет подтверждённый этап. */
export async function productInitialStatus(tx: Prisma.TransactionClient, project: {
  id: string; stage: ProjectStage;
}): Promise<ProductStatus> {
  let stage = project.stage;
  if (SERVICE_STAGES.includes(stage)) {
    const previous = await tx.projectStageHistory.findFirst({
      where: { projectId: project.id, OR: [
        { toStage: { in: ORDINARY_STAGES } },
        { fromStage: { in: ORDINARY_STAGES } },
      ] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { toStage: true, fromStage: true },
    });
    // fromStage — подтверждённый этап самого свежего перехода, в том числе импорта.
    const candidate = previous
      ? (ORDINARY_STAGES.includes(previous.toStage) ? previous.toStage : previous.fromStage)
      : null;
    stage = candidate && isActiveProjectStage(candidate) ? candidate : "LEAD";
  }
  return isPreContractProjectStage(stage) ? "DRAFT" : "PREPARATION";
}

/** Подтверждение заказа не завершает процентный этап и не создаёт начислений. */
export async function promoteProjectDrafts(tx: Prisma.TransactionClient, actor: DomainActor,
  projectId: string, changedAt: Date, operationRootId?: string) {
  const drafts = await tx.product.findMany({
    where: { projectId, status: "DRAFT", deletedAt: null },
    select: { id: true, number: true }, orderBy: { id: "asc" },
  });
  const eventIds: string[] = [];
  for (const product of drafts) {
    const changed = await tx.product.updateMany({
      where: { id: product.id, status: "DRAFT", deletedAt: null }, data: { status: "PREPARATION", statusChangedAt: changedAt },
    });
    if (changed.count !== 1) throw new Error("Статус черновика изменён другим пользователем");
    await tx.productStatusHistory.create({ data: {
      productId: product.id, fromStatus: "DRAFT", toStatus: "PREPARATION",
      changedById: actor.id, comment: "Подтверждение договора проекта", createdAt: changedAt,
    } });
    await writeChangeLogInTransaction(tx, {
      actorType: "user", actorId: actor.id, actorName: actor.name, source: actor.source,
      entity: "product", entityId: product.id, action: "status", operationRootId, field: "status",
      oldValue: "DRAFT", newValue: "PREPARATION", createdAt: changedAt,
    },{...productJournalContext(product),...automationJournalContext(actor,"Подтверждение договора проекта")});
    const event = await tx.domainEvent.create({ data: {
      type: "product.statusChanged", actor: actor.id,
      payload: { productId: product.id, number: product.number, from: "DRAFT", to: "PREPARATION", projectId, reason: "project.contract" },
    } });
    eventIds.push(event.id);
  }
  return { eventIds, productIds: drafts.map(product => product.id) };
}
