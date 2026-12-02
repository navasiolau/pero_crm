import type { ProductStatus, Role } from "@prisma/client";

export const LATE_PRODUCT_READ_STATUSES = ["STORAGE", "INSTALLATION", "DONE"] as const satisfies readonly ProductStatus[];

/** Производственные этапы, на которых роль позволяет выполнять операции. */
export function fieldProductStatuses(roles: readonly Role[]): ProductStatus[] {
  const statuses: ProductStatus[] = [];
  if (roles.includes("WORKER")) statuses.push("PRODUCTION", "STORAGE");
  if (roles.includes("MOUNTER")) statuses.push("INSTALLATION");
  return statuses;
}

export function fieldProductReadStatuses(roles: readonly Role[]): ProductStatus[] {
  const operationalStatuses = fieldProductStatuses(roles);
  if (!operationalStatuses.length) return [];
  return [...new Set<ProductStatus>(["PRODUCTION", ...LATE_PRODUCT_READ_STATUSES, ...operationalStatuses])];
}

export function lateProductDetailStatuses(roles: readonly Role[]): ProductStatus[] {
  return roles.includes("ENGINEER") || roles.includes("WORKER") || roles.includes("MOUNTER")
    ? [...LATE_PRODUCT_READ_STATUSES] : [];
}
