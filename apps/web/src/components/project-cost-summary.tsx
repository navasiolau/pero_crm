"use client";

import { useRouter } from "next/navigation";
import { DataTable, type DataColumn } from "@/components/ui/data-table";
import { formatAmount } from "@/lib/format";
import type { CostReport, ExpenseTotals } from "@/server/finance/contracts";

type Line = CostReport["lines"][number] & { id: string; label: string };
const parts: [keyof ExpenseTotals, string][] = [
  ["MATERIAL", "Материалы"], ["PIECE", "Работы"], ["ENGINEERING", "Инженер"],
  ["ASSEMBLY", "Сборка"], ["INSTALLATION", "Монтаж"], ["OTHER", "Прочее"], ["TOTAL", "Итого"],
];

function amount(value: number | null) {
  return value === null ? <span className="text-amber-700 dark:text-amber-400">Нет данных</span>
    : formatAmount(value, "BYN");
}

export function ProjectCostSummary({ report }: { report: CostReport }) {
  const router = useRouter();
  const lines = report.lines.map(({product, amounts}) => ({
    id: product?.id ?? "common", product, amounts,
    label: product ? product.number + (product.archived ? " · архив" : "") : "Общие расходы проекта",
  }));
  const columns: DataColumn<Line>[] = [
    { id: "number", header: "Изделие", searchValue: line => line.label,
      cell: line => <span className={line.product && !line.product.archived ? "text-primary underline-offset-4 hover:underline" : ""}>{line.label}</span> },
    ...parts.map(([key, header]) => ({
      id: key, header, sortable: true, headerClassName: "text-right", className: "text-right tabular-nums" + (key === "TOTAL" ? " font-semibold" : ""),
      sortValue: (line: Line) => line.amounts[key] ?? Number.NEGATIVE_INFINITY, cell: (line: Line) => amount(line.amounts[key]),
    })),
  ];
  return <section className="min-w-0 space-y-3">
    <h3 className="text-lg font-semibold">Расходы по изделиям</h3>
    <DataTable<Line> columns={columns} rows={lines} defaultPageSize={20} searchPlaceholder="Номер изделия…"
      footerRow={{ id: "total", label: "Итого по проекту", amounts: report.total, product: null }}
      rowClassName={line => !line.product || line.product.archived ? "cursor-default text-muted-foreground" : undefined}
      onRowClick={line => { if (line.product && !line.product.archived) router.push("/products/" + encodeURIComponent(line.product.id) + "#finance"); }}
      renderMobileCard={line => <div className="space-y-2 text-sm">
        <div className="flex flex-wrap justify-between gap-2 font-semibold"><span>{line.label}</span>{amount(line.amounts.TOTAL)}</div>
        {parts.filter(([key]) => key !== "TOTAL" && line.amounts[key] !== 0).map(([key,label]) =>
          <div className="flex justify-between gap-2" key={key}><span className="text-muted-foreground">{label}</span>{amount(line.amounts[key])}</div>)}
      </div>} />
  </section>;
}
