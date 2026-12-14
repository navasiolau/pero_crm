"use client";
import { TableThumbnail } from "@/components/table-thumbnail";
import { CardNumber } from "@/components/card-number";

import Link from "next/link";
import { TriangleAlert } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { DataTable, type DataColumn } from "@/components/ui/data-table";
import { useListParams } from "@/lib/list-params";
import { projectDetailHref } from "@/lib/project-return-navigation";
import { cn } from "@/lib/utils";
import { daysOnStage, stageLabels, stageStyles } from "@/lib/stages";

import { formatAmount } from "@/lib/format";
import type { ProjectCard } from "./projects-view";

// Табличный вид проектов (§7): сортировка/пагинация — серверные
// (события → URL), поиск — в фильтр-баре над таблицей.
export function ProjectsTable({
  projects,
  total,
  page,
  pageSize,
  showAmount,
  onOpen,
}: {
  projects: ProjectCard[];
  total: number;
  page: number;
  pageSize: number;
  showAmount: boolean;
  onOpen: (id: string) => void;
}) {
  const { get, set, query } = useListParams();

  const thumbnail = (row: ProjectCard) => (
    <TableThumbnail entity="project" number={row.number} title={row.title} href={projectDetailHref(row.id, query)} file={row.coverFile} />
  );

  const projectTitle = (row: ProjectCard) => (
    <span className="line-clamp-2" title={row.title}>{row.title}</span>
  );

  const columns: DataColumn<ProjectCard>[] = [
    {
      id: "number",
      header: "Номер",
      sortable: true,
      cell: (row) => <span className="font-medium">{row.number}</span>,
    },
    {
      id: "image",
      header: "Изображение",
      className: "w-20 py-1.5",
      cell: thumbnail,
    },
    {
      id: "title",
      header: "Название",
      sortable: true,
      className: "w-1/4 max-w-md whitespace-normal [overflow-wrap:anywhere]",
      cell: projectTitle,
    },
    {
      id: "stage",
      header: "Статус",
      sortable: true,
      cell: (row) => (
        <span className="flex flex-col items-start gap-1">
          <Badge
            variant="outline"
            className={cn("border-transparent", stageStyles[row.stage].badge)}
          >
            {stageLabels[row.stage]} · {daysOnStage(row.stageChangedAt)} дн.
          </Badge>
          {row.hasMaterialShortage ? (
            <Badge variant="destructive" className="text-xs">
              <TriangleAlert />
              Нехватка материалов
            </Badge>
          ) : null}
        </span>
      ),
    },
    {
      id: "client",
      header: "Клиент",
      sortable: true,
      className: "max-w-60 whitespace-normal [overflow-wrap:anywhere]",
      cell: (row) => (
        <Link
          href="/clients"
          className="line-clamp-2 underline-offset-2 hover:underline"
          title={row.clientName}
          onClick={(event) => event.stopPropagation()}
        >
          {row.clientName}
        </Link>
      ),
    },
    {
      id: "products",
      header: "Изделий",
      sortable: true,
      className: "text-right",
      headerClassName: "text-right",
      cell: (row) => row.productsCount,
    },
    {
      id: "manager",
      header: "Менеджер",
      sortable: true,
      className: "max-w-60 whitespace-normal [overflow-wrap:anywhere]",
      cell: (row) => (
        <span className="line-clamp-2 text-muted-foreground" title={row.managerName ?? undefined}>{row.managerName ?? "—"}</span>
      ),
    },
    ...(showAmount
      ? [
          {
            id: "amount",
            header: "Сумма проекта",
            // Σ цен изделий + доставка/выгрузка/монтаж считается по строкам — сервером не сортируется
            sortable: false,
            headerClassName: "text-right",
            className: "text-right",
            cell: (row: ProjectCard) => formatAmount(row.totalPrice, row.currency),
          } satisfies DataColumn<ProjectCard>,
        ]
      : []),
  ];

  return (
    <DataTable
      columns={columns}
      rows={projects}
      renderMobileCard={(row) => (
        <div className="flex flex-col items-start gap-3 text-sm">
          <div className="flex w-full min-w-0 items-center gap-3">
            {thumbnail(row)}
            <Link href={projectDetailHref(row.id, query)} className="min-h-12 min-w-0 flex-1 font-medium underline-offset-2 [overflow-wrap:anywhere] hover:underline">
              <span className="block text-xs text-muted-foreground">Проект <CardNumber>{row.number}</CardNumber></span>
              {projectTitle(row)}
            </Link>
          </div>
          <Badge variant="outline" className={cn("border-transparent", stageStyles[row.stage].badge)}>{stageLabels[row.stage]} · {daysOnStage(row.stageChangedAt)} дн.</Badge>
          {row.hasMaterialShortage && <Badge variant="destructive"><TriangleAlert />Нехватка материалов</Badge>}
          <dl className="flex w-full flex-col gap-2 [overflow-wrap:anywhere]">
            <div><dt className="text-xs text-muted-foreground">Клиент</dt><dd><Link href="/clients" className="block min-h-11 underline-offset-2 hover:underline">{row.clientName}</Link></dd></div>
            <div><dt className="text-xs text-muted-foreground">Менеджер</dt><dd>{row.managerName ?? "—"}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Изделий</dt><dd>{row.productsCount}</dd></div>
            {showAmount && <div><dt className="text-xs text-muted-foreground">Сумма проекта</dt><dd>{formatAmount(row.totalPrice, row.currency)}</dd></div>}
          </dl>
        </div>
      )}
      emptyText="Проектов не найдено — ослабьте фильтры"
      onRowClick={(row) => onOpen(row.id)}
      server={{
        total,
        page,
        pageSize,
        sort: get("sort") || "number",
        dir: get("dir") === "asc" ? "asc" : "desc",
        onPageChange: (next) => set({ page: String(next) }),
        onSortChange: (columnId, dir) =>
          set({ sort: columnId, dir, page: null }),
        onPageSizeChange: (size) => set({ pageSize: String(size), page: null }),
      }}
    />
  );
}
