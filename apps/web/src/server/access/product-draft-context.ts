import type { Prisma } from "@prisma/client";

/** Данные родительского проекта без доступа к позициям КП. */
export const productDraftAccessRelations = {
  project: { select: { id: true, deletedAt: true } },
} satisfies Prisma.ProductInclude;

export const productDraftAccessSelect = {
  projectId: true, deletedAt: true, ...productDraftAccessRelations,
} satisfies Prisma.ProductSelect;
