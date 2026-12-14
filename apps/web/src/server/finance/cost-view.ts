import type { ProjectEconomics } from "./queries";
import type { ProjectEconomicsView, ProjectExpenseRow } from "./contracts";
import type { FinanceWorkspaceActor } from "./project-refs";
import { costArticles, costReport } from "./cost-report";
import { detailedCostsAllowed } from "./labor-costs";

/** Не передаём клиенту исходную серверную проекцию с данными исполнителей. */
export function projectCostView(actor: FinanceWorkspaceActor, facts: ProjectEconomics, direct: ProjectExpenseRow[]) {
  const { expectedPrice, paidTotal, expensesTotal, payrollTotal, margin, marginAtFullPrice, expenseBreakdown, actualTotal } = facts;
  const economics: ProjectEconomicsView = {
    expectedPrice, paidTotal, expensesTotal, payrollTotal, margin, marginAtFullPrice, expenseBreakdown, actualTotal,
  };
  if (!detailedCostsAllowed(actor) || !facts.details) return { economics, expenseRows: direct };
  const expenseRows = [...direct, ...facts.details.accruals].sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  economics.expenseBreakdown = costArticles(expenseRows);
  economics.costReport = costReport(facts.details.products, expenseRows);
  return { economics, expenseRows };
}
