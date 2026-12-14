"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, Search } from "lucide-react";

import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { useTelegramFinanceUi } from "@/components/telegram-finance-scope";

interface DataColumnSort<TRow> {
  id: string;
  header: string;
  sortValue?: (row: TRow) => string | number;
}

export interface DataColumn<TRow> extends DataColumnSort<TRow> {
  cell: (row: TRow) => ReactNode;
  sortable?: boolean;
  additionalSorts?: DataColumnSort<TRow>[];
  /** Строки для поиска; если не задано — используется sortValue */
  searchValue?: (row: TRow) => string;
  className?: string;
  headerClassName?: string;
}

/** Сервер-режим: поиск/сортировка/пагинация живут снаружи (в URL),
 * таблица только отображает страницу и отдаёт события. */
export interface DataTableServerState {
  total: number;
  page: number; // 1-based
  pageSize: number;
  sort: string | null;
  dir: "asc" | "desc";
  onPageChange: (page: number) => void;
  onSortChange: (columnId: string, dir: "asc" | "desc") => void;
  onPageSizeChange?: (size: number) => void;
  onShowAll?: () => void;
  allRows?: boolean;
}

// Универсальная таблица: поиск по строкам, сортировка по клику на заголовок,
// пагинация с выбором размера страницы. Использовать для ВСЕХ табличных
// списков сущностей (§ревью: таблица ≠ полная информация, но обязана
// искать, сортировать и листать).
export function DataTable<TRow extends { id: string }>({
  columns,
  rows,
  searchPlaceholder = "Поиск…",
  emptyText = "Ничего не найдено",
  onRowClick,
  rowAriaLabel,
  rowClassName,
  defaultPageSize = 10,
  server,
  renderMobileCard,
  tableSummary,
  footerRow,
  tableHeaderClassName,
}: {
  columns: DataColumn<TRow>[];
  rows: TRow[];
  searchPlaceholder?: string;
  emptyText?: string;
  onRowClick?: (row: TRow) => void;
  /** Опциональная клавиатурная активация строки с понятным доступным названием. */
  rowAriaLabel?: (row: TRow) => string;
  /** Доп. класс строки по условию (напр. подсветка нехватки материалов) */
  rowClassName?: (row: TRow) => string | undefined;
  defaultPageSize?: number;
  /** Сервер-режим: поиск/сортировка/пагинация — снаружи (в URL) */
  server?: DataTableServerState;
  /** Карточный вид до 768 px; данные, сортировка и пагинация общие. */
  renderMobileCard?: (row: TRow) => ReactNode;
  /** Общий заголовок таблицы и карточек, включая счётчик записей. */
  tableSummary?: ReactNode | ((filtered: TRow[]) => ReactNode);
  /** Итог по всему набору. Строка не участвует в сортировке и пагинации. */
  footerRow?: TRow;
  tableHeaderClassName?: string;
}) {
  const telegram = useTelegramFinanceUi();
  const [query, setQuery] = useState("");
  const [sortId, setSortId] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(defaultPageSize);
  const sortOptions = useMemo(() => columns.flatMap(column => [
    ...(column.sortable ? [column] : []),
    ...(column.additionalSorts ?? []),
  ]), [columns]);
  const hasSummary = tableSummary !== undefined && tableSummary !== null;
  const mobileCard = renderMobileCard ?? (telegram ? (row: TRow) => (
    <dl className="grid gap-2">
      {columns.map(column => {
        const value = column.cell(row);
        if (value == null) return null;
        return (
          <div key={column.id} className={cn("min-w-0", column.header
            ? "grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)] items-baseline gap-2"
            : "border-t pt-2")}>
            <dt className={column.header ? "text-sm text-muted-foreground" : "sr-only"}>
              {column.header || "Действия"}
            </dt>
            <dd className="min-w-0 wrap-anywhere text-sm font-medium">{value}</dd>
          </div>
        );
      })}
    </dl>
  ) : undefined);

  const filtered = useMemo(() => {
    // Сервер-режим: данные уже отфильтрованы и отсортированы на сервере
    if (server) return rows;
    const needle = query.trim().toLowerCase();
    let result = rows;
    if (needle) {
      result = result.filter((row) =>
        columns.some((column) => {
          const getter = column.searchValue ?? column.sortValue;
          if (!getter) return false;
          return String(getter(row)).toLowerCase().includes(needle);
        }),
      );
    }
    if (sortId) {
      const column = sortOptions.find((item) => item.id === sortId);
      if (column?.sortValue) {
        const getter = column.sortValue;
        result = [...result].sort((a, b) => {
          const va = getter(a);
          const vb = getter(b);
          const cmp =
            typeof va === "number" && typeof vb === "number"
              ? va - vb
              : String(va).localeCompare(String(vb), "ru");
          return sortDir === "asc" ? cmp : -cmp;
        });
      }
    }
    return result;
  }, [rows, columns, query, sortOptions, sortId, sortDir, server]);

  const totalCount = server ? server.total : filtered.length;
  const activePageSize = server ? server.pageSize : pageSize;
  const allRows = server?.allRows === true;
  const pageCount = Math.max(1, Math.ceil(totalCount / activePageSize));
  const localSafePage = Math.min(page, pageCount - 1);
  const safePage = server ? server.page - 1 : localSafePage;
  const pageRows = server
    ? filtered
    : filtered.slice(safePage * activePageSize, safePage * activePageSize + activePageSize);

  // Клик по заголовку: клиентский режим крутит локальную сортировку,
  // серверный — отдаёт событие наверх (в URL)
  function toggleSort(column: DataColumnSort<TRow>) {
    if (server) {
      if (server.sort === column.id) {
        server.onSortChange(column.id, server.dir === "asc" ? "desc" : "asc");
      } else {
        server.onSortChange(column.id, "asc");
      }
      return;
    }
    if (!column.sortValue) return;
    setPage(0);
    if (sortId === column.id) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortId(column.id);
      setSortDir("asc");
    }
  }

  const activeSortId = server ? server.sort : sortId;
  const activeSortDir = server ? server.dir : sortDir;

  function sortIcon(id: string) {
    if (activeSortId !== id) return <ArrowUpDown className="size-3.5 opacity-40" aria-hidden="true" />;
    return activeSortDir === "asc"
      ? <ArrowUp className="size-3.5" aria-hidden="true" />
      : <ArrowDown className="size-3.5" aria-hidden="true" />;
  }

  function renderHeading(column: DataColumn<TRow>) {
    if (!column.sortable || (!column.sortValue && !server)) return column.header;
    const className = cn("flex items-center gap-1 hover:text-foreground",
      column.headerClassName?.includes("text-right") && "w-full justify-end");
    if (!column.additionalSorts?.length) return (
      <button type="button" className={className} onClick={() => toggleSort(column)}>
        {column.header}{sortIcon(column.id)}
      </button>
    );
    const choices = [column, ...column.additionalSorts].filter(option => server || option.sortValue);
    const selected = choices.find(option => option.id === activeSortId);
    return <DropdownMenu>
      <DropdownMenuTrigger className={className}>
        {column.header}
        {selected ? sortIcon(selected.id) : <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {choices.map(option => <DropdownMenuItem key={option.id} onClick={() => toggleSort(option)}>
          {option.header}{sortIcon(option.id)}
        </DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>;
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {server ? null : (
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(0);
            }}
            placeholder={searchPlaceholder}
            className="pl-8"
          />
        </div>
      )}

      <div className={hasSummary ? "min-w-0 overflow-hidden rounded-xl border" : "contents"}>
        {hasSummary && <div className="border-b px-3 py-2">{typeof tableSummary === "function" ? tableSummary(filtered) : tableSummary}</div>}
        {mobileCard ? (
          <div className={cn("flex min-w-0 flex-col gap-3 md:hidden", hasSummary && "p-2")}>
            {(!telegram || sortOptions.some(column => server || column.sortValue)) && <label className="flex min-w-0 flex-col gap-1 text-sm">
              Сортировка
              <select
                aria-label="Сортировка"
                className="min-h-12 w-full min-w-0 rounded-lg border bg-background px-2 text-sm"
                value={activeSortId ? `${activeSortId}:${activeSortDir}` : ""}
                onChange={(event) => {
                  const [id, direction] = event.target.value.split(":");
                  const dir = direction === "desc" ? "desc" : "asc";
                  if (server) server.onSortChange(id, dir);
                  else { setSortId(id); setSortDir(dir); setPage(0); }
                }}
              >
                {!activeSortId && <option value="">По умолчанию</option>}
                {sortOptions.filter((column) => server || column.sortValue).flatMap((column) => [
                  <option key={`${column.id}:asc`} value={`${column.id}:asc`}>{column.header} ↑</option>,
                  <option key={`${column.id}:desc`} value={`${column.id}:desc`}>{column.header} ↓</option>,
                ])}
              </select>
            </label>}
            {pageRows.map((row) => <article key={row.id} data-slot="mobile-list-card"
              aria-label={rowAriaLabel?.(row)}
              tabIndex={onRowClick ? 0 : undefined}
              className={cn("rounded-xl border p-4", onRowClick && "cursor-pointer focus-visible:outline-ring", rowClassName?.(row))}
              onClick={event => {
                // Ссылки и кнопки внутри карточки сохраняют собственное действие.
                if (event.target instanceof Element && event.target.closest("a,button,input,select,textarea,[role='button']")) return;
                if (rowAriaLabel) event.currentTarget.focus({ preventScroll: true });
                onRowClick?.(row);
              }}
              onKeyDown={event => {
                if (onRowClick && event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault(); onRowClick(row);
                }
              }}>{mobileCard(row)}</article>)}
            {footerRow && <div className="rounded-lg bg-muted p-3 font-semibold">{mobileCard(footerRow)}</div>}
            {pageRows.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">{emptyText}</p>}
          </div>
        ) : null}

        <div className={cn("min-w-0", !hasSummary && "rounded-xl border", mobileCard && "hidden md:block")}>
          <Table>
            <TableHeader className={tableHeaderClassName}>
              <TableRow>
                {columns.map((column) => (
                  <TableHead
                    key={column.id}
                    className={column.headerClassName}
                    aria-label={column.additionalSorts?.length ? column.header : undefined}
                  >
                    {renderHeading(column)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageRows.map((row) => (
                <TableRow
                  key={row.id}
                  aria-label={rowAriaLabel?.(row)}
                  tabIndex={rowAriaLabel && onRowClick ? 0 : undefined}
                  className={cn(onRowClick && "cursor-pointer", rowAriaLabel && "focus-visible:outline-ring", rowClassName?.(row))}
                  onClick={event => {
                    if (rowAriaLabel && event.target instanceof Element && event.target.closest("a,button,input,select,textarea,[role='button']")) return;
                    if (rowAriaLabel) event.currentTarget.focus({ preventScroll: true });
                    onRowClick?.(row);
                  }}
                  onKeyDown={event => {
                    if (rowAriaLabel && onRowClick && event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault(); onRowClick(row);
                    }
                  }}
                >
                  {columns.map((column) => (
                    <TableCell key={column.id} className={column.className}>
                      {column.cell(row)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              {pageRows.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={columns.length}
                    className="py-12 text-center text-muted-foreground"
                  >
                    {emptyText}
                  </TableCell>
                </TableRow>
              ) : null}
              {footerRow && <TableRow className="bg-muted font-semibold">
                {columns.map(column => <TableCell key={column.id} className={column.className}>{column.cell(footerRow)}</TableCell>)}
              </TableRow>}
            </TableBody>
          </Table>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span>На странице:</span>
          <Select
            value={allRows ? "all" : String(activePageSize)}
            onValueChange={(value) => {
              if (value === "all") {
                server?.onShowAll?.();
                return;
              }
              const size = Number(value ?? 10);
              if (server?.onPageSizeChange) {
                server.onPageSizeChange(size);
                return;
              }
              setPageSize(size);
              setPage(0);
            }}
          >
            <SelectTrigger className="h-8 w-20">
              <SelectValue>{allRows ? "Все" : activePageSize}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {[10, 20, 50, 100].map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size}
                </SelectItem>
              ))}
              {server?.onShowAll ? <SelectItem value="all">Все</SelectItem> : null}
            </SelectContent>
          </Select>
          {!hasSummary && <span>
            · {totalCount} {totalCount === 1 ? "запись" : "записей"}
          </span>}
        </div>
        {!allRows && <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={safePage === 0}
            onClick={() =>
              server ? server.onPageChange(safePage) : setPage(safePage - 1)
            }
          >
            Назад
          </Button>
          <span>
            Стр. {safePage + 1} из {pageCount}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={safePage >= pageCount - 1}
            onClick={() =>
              server ? server.onPageChange(safePage + 2) : setPage(safePage + 1)
            }
          >
            Вперёд
          </Button>
        </div>}
      </div>
    </div>
  );
}
