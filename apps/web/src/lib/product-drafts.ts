import type { ProductStatus, ProjectStage, Role } from "@prisma/client";
import { ADMIN_ROLES, hasAnyRole } from "./roles";

export function isPreContractProjectStage(stage: ProjectStage): boolean {
  return stage === "LEAD" || stage === "ESTIMATE";
}

/** Неизвестный контекст черновика в старой форме не разрешает обход договора. */
export function isProductDraftLocked(status: ProductStatus, stage?: ProjectStage | null): boolean {
  return status === "DRAFT" && (!stage || isPreContractProjectStage(stage));
}
/** Права редактора КП не открывают карточку изделия до договора. */
export function canViewProductDrafts(roles: readonly Role[]): boolean {
  return hasAnyRole([...roles], ADMIN_ROLES);
}

type DraftLiveProject = { id: string; deletedAt?: Date | string | null };
/** Только контекст из серверного select; отсутствие любого live-поля запрещает доступ. */
export type ProductDraftAccessContext = {
  projectId?: string;
  deletedAt?: Date | string | null;
  project?: DraftLiveProject | null;
  proposalItem?: {
    deletedAt?: Date | string | null;
    proposal: {
      projectId: string | null;
      deletedAt?: Date | string | null;
      project?: DraftLiveProject | null;
    };
  } | null;
};

/** Старые вызовы могут передать контекст КП, но право определяется исключительно ролями. */
export const canAccessProductDraft: (roles: readonly Role[], context?: ProductDraftAccessContext) => boolean = canViewProductDrafts;
