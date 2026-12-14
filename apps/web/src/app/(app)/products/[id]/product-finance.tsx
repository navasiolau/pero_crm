import { ProjectExpenseLedger } from "@/components/project-expense-ledger";
import { formatAmount } from "@/lib/format";
import type { ProductCosts } from "@/server/finance/product-costs";
import { cn } from "@/lib/utils";

export function ProductFinance({ data }: { data: ProductCosts }) {
  const figures = [
    { label: "Стоимость позиции · " + data.quantity + " шт.", amount: data.price },
    { label: "Фактические расходы", amount: data.actual },
    { label: "Остаток после расходов", amount: data.balance },
  ];
  return <section id="finance" data-product-section="finance" aria-labelledby="product-finance-title"
    className="min-w-0 scroll-mt-20 space-y-4">
    <h2 id="product-finance-title" className="text-lg font-semibold">Финансы</h2>
    <dl className="grid gap-3 sm:grid-cols-3">
      {figures.map(({ label, amount }) => <div key={label} className="rounded-xl border bg-card p-4">
        <dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className={cn("mt-2 text-xl font-semibold tabular-nums", amount !== null && amount < 0 && "text-destructive")}>
          {amount === null ? "Нет данных" : formatAmount(amount, "BYN")}
        </dd>
      </div>)}
    </dl>
    <p className="text-sm text-muted-foreground">Учтены расходы на всю позицию. Общие расходы приведены в финансах проекта.</p>
    {data.articles.length > 0 && <dl className="flex flex-wrap gap-x-8 gap-y-3 rounded-xl bg-muted/50 px-4 py-3">
      {data.articles.map(item => <div key={item.key}>
        <dt className="text-sm text-muted-foreground">{item.label}</dt>
        <dd className="font-medium tabular-nums">{item.amount === null ? "Нет данных" : formatAmount(item.amount, "BYN")}</dd>
      </div>)}
    </dl>}
    <ProjectExpenseLedger rows={data.rows} breakdown={data.articles} />
  </section>;
}
