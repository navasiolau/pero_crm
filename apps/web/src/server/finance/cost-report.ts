import { sumByn } from "@/lib/history-byn";
import type { CostReport, ExpenseProduct, ExpenseTotals, ProjectExpenseRow } from "./contracts";
import type { ExpenseBreakdownRow } from "./project-expense-facts";

export function expenseProduct(row: ProjectExpenseRow) {
  return row.stock?.product ?? row.labor?.product ?? null;
}

function totals(rows: readonly ProjectExpenseRow[]): ExpenseTotals {
  const amounts: Record<keyof ExpenseTotals, (number | null)[]> = {
    MATERIAL: [], PIECE: [], ENGINEERING: [], ASSEMBLY: [], INSTALLATION: [], OTHER: [], TOTAL: [],
  };
  for (const row of rows) {
    const key = row.stock ? "MATERIAL" : row.labor?.kind ?? "OTHER";
    amounts[key].push(row.bynAmount);
    amounts.TOTAL.push(row.bynAmount);
  }
  return { MATERIAL: sumByn(amounts.MATERIAL), PIECE: sumByn(amounts.PIECE),
    ENGINEERING: sumByn(amounts.ENGINEERING), ASSEMBLY: sumByn(amounts.ASSEMBLY),
    INSTALLATION: sumByn(amounts.INSTALLATION), OTHER: sumByn(amounts.OTHER), TOTAL: sumByn(amounts.TOTAL) };
}

export function costReport(products: readonly ExpenseProduct[], rows: readonly ProjectExpenseRow[]): CostReport {
  const byProduct = new Map(products.map(product => [product.id, { product, rows: [] as ProjectExpenseRow[] }]));
  const common: ProjectExpenseRow[] = [];
  for (const row of rows) {
    const product = expenseProduct(row);
    if (!product) { common.push(row); continue; }
    // Расходы снятых с заказа изделий остаются в истории собственной строкой.
    const group = byProduct.get(product.id) ?? { product, rows: [] };
    group.rows.push(row);
    byProduct.set(product.id, group);
  }
  const lines: CostReport["lines"] = Array.from(byProduct.values(), group => ({ product: group.product, amounts: totals(group.rows) }));
  lines.push({ product: null, amounts: totals(common) });
  return { lines, total: totals(rows) };
}

export function costArticles(rows: readonly ProjectExpenseRow[]): ExpenseBreakdownRow[] {
  const articles = new Map<string, { label: string; amounts: (number | null)[] }>();
  for (const row of rows) {
    const group = articles.get(row.article.key) ?? { label: row.article.label, amounts: [] };
    group.amounts.push(row.bynAmount);
    articles.set(row.article.key, group);
  }
  return Array.from(articles, ([key, group]) => ({ key, label: group.label, amount: sumByn(group.amounts) }));
}
