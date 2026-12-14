import type { ViewableFile } from "@/lib/viewable-file";
import type { ExpenseBreakdownRow } from "./project-expense-facts";
import type { StockPurchaseView } from "@/server/warehouse/stock-purchase-view";

export type ExpenseProduct = { id: string; number: string; archived?: boolean };
export type LaborKind = "PIECE" | "ENGINEERING" | "ASSEMBLY" | "INSTALLATION" | "OTHER";
export type LaborDetail = {
  kind: LaborKind;
  product: ExpenseProduct | null;
  title: string;
  recipients: Array<{ name: string; bynAmount: number | null; work?: string }>;
  quantity?: string;
  unit?: string;
  unitPrice?: string;
  rate?: string;
  basis?: string;
  currency?: string;
  originalId?: string;
};

export type ExpenseTotals = Record<LaborKind | "MATERIAL" | "TOTAL", number | null>;
export type CostReport = {
  lines: Array<{ product: ExpenseProduct | null; amounts: ExpenseTotals }>;
  total: ExpenseTotals;
};

export type ProjectExpenseRow = {
  id: string;
  source: "PAYMENT" | "WAREHOUSE_ISSUE" | "WAREHOUSE_RETURN" | "PAYROLL" | "PERCENTAGE" | "ADJUSTMENT" | "COMPENSATION";
  labor?: LaborDetail;
  sourceId: string;
  date: string;
  article: { key: string; label: string };
  bynAmount: number | null;
  comment: string | null;
  createdByName: string | null;
  payment: PaymentRow | null;
  stock: {
    materialId: string; materialName: string; unit: string; quantity: string; unitPrice: string | null;
    product: ExpenseProduct | null; sourceMovementId: string | null;
  } | null;
};

export type PaymentRow = {
  id: string;
  direction: "INCOME" | "EXPENSE";
  amount: number;
  currency: string;
  rate: number;
  bynAmount: number;
  projectAmount: number | null;
  paidAt: string;
  comment: string | null;
  cashAccountName: string | null;
  expenseArticleName: string | null;
  createdByName: string | null;
  reportDocument: ViewableFile | null;
  reportDocuments?: ViewableFile[];
  stockPurchase: StockPurchaseView | null;
  logisticsTripId?: string | null;
};
export type ProjectEconomicsView = {
  costReport?: CostReport;
  actualTotal?: number | null;
  expectedPrice: number | null;
  paidTotal: number | null;
  expensesTotal: number | null;
  payrollTotal: number | null;
  margin: number | null;
  marginAtFullPrice: number | null;
  expenseBreakdown: ExpenseBreakdownRow[];
};
export type CashAccountOption = { id: string; name: string; currency: string; isDefault?: boolean };
export type ExpenseArticleOption = { id: string; name: string };
export type ExpenseArticleCreateResult = { ok: true; article: ExpenseArticleOption } | { ok: false; error: string };
