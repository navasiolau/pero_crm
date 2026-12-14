import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma, type Role } from "@prisma/client";
import { getProjectEconomics } from "../src/server/finance/queries";
import { projectCostView } from "../src/server/finance/cost-view";
import { costReport } from "../src/server/finance/cost-report";
import type { ProjectExpenseRow } from "../src/server/finance/contracts";

const d = (n: number) => new Prisma.Decimal(n);
const date = new Date("2026-12-01T10:00:00Z");
const product = { id: "a", number: "205.1", projectId: "p", deletedAt: null };
const second = { ...product, id: "b", number: "205.2" };
const admin = { id: "actor", roles: ["ADMIN"] as Role[] };
function data(unknown = false) {
  const task = { projectId: "p", product, title: "Раскрой", quantity: d(2) };
  const ordinary = { id: "piece", scheme: "PIECE", task, workId: "w", createdAt: date,
    user: { name: "Сдельщик" }, currency: "BYN", amount: d(60), bynAmount: null };
  return {
    project: { findUnique: async () => ({ currency: "BYN", products: [product, second].map(p => ({ ...p, expectedPrice:d(500), quantity:2 })),
      works:[{ id:"w", product, title:"Раскрой", projectId:"p", priceSnapshot:d(30), unitSnapshot:"шт." }] }) },
    payrollEntry: { findMany: async ({ where }: Prisma.PayrollEntryFindManyArgs) => {
      assert.deepEqual(where?.scheme, { not:"PERCENT_TURNOVER" });
      assert.equal(where?.percentageAdjustmentId,null);
      assert.equal(where?.settlementShareId,null);
      assert.equal(where?.percentageCompletionShareId,null);
      return [ordinary, { ...ordinary, id: "minus", compensatesId: "piece", amount: d(-60) },
        { ...ordinary, id: "plus", compensatesId: "piece", amount: d(60), task: null },
        { ...ordinary, id:"shared", task:null, workId:null, currency:unknown ? "EUR" : "BYN", amount:d(55) }];
    } },
    productStageSettlement: { findMany: async () => [{ id:"old", pool:{kind:"INSTALLATION"}, product:second,
      closedAt:date, ratePercentSnapshot:d(2),priceSnapshot:d(1000),productCurrency:"BYN", bynAmount:d(20),
      shares:[{userNameSnapshot:"Монтажник",bynAmount:d(20),workTitleSnapshot:"Установка"}] }] },
    productPercentageCompletion: { findMany: async ({ where }: Prisma.ProductPercentageCompletionFindManyArgs) => {
      assert.equal(where?.state, "SETTLED");
      return ["ENGINEERING", "ASSEMBLY"].map((kind,i)=>({id:kind, kind, product, calculationVersion:4,
        priceSnapshot:d(500),totalSnapshot:d(1000),quantitySnapshot:2,ratePercentSnapshot:d(i?4:6),
        completedAt:date, productCurrency:"BYN", bynAmount:d(i?40:30),
        shares:[{userNameSnapshot:"Исполнитель", bynAmount:d(i?40:30),adjustments:i?[]:[
          {id:"adj",createdAt:date,unitPrice:d(500),quantity:2,ratePercent:d(5),delta:d(-5)}]}]}));
    } },
  } as unknown as Parameters<typeof getProjectEconomics>[1];
}
const payments = [{direction:"INCOME",bynAmount:500,expenseArticle:null}];
const stockMovements = [{type:"EXPENSE",totalByn:120},{type:"RETURN",totalByn:20}];
const stock: ProjectExpenseRow[] = stockMovements.map((item,i)=>({
  id:String(i),sourceId:String(i),source:i?"WAREHOUSE_RETURN":"WAREHOUSE_ISSUE",article:{key:"warehouse",label:"Склад"},
  comment:null,createdByName:null,payment:null,date:date.toISOString(),bynAmount:i?-20:120,
  stock:{product,materialId:"m",materialName:"Плита",unit:"шт.",quantity:i?"1":"6",unitPrice:"20",sourceMovementId:null},
}));

test("Расходы сходятся с маржой, включая работы без productId, корректировки и старые снимки",async()=>{
  const result = await getProjectEconomics("p",data(),{payments,stockMovements},admin);
  assert.ok(result);
  const view = projectCostView(admin,result,stock);
  assert.equal(result.actualTotal,300);
  assert.equal(result.margin,200);
  assert.equal(result.marginAtFullPrice,1700);
  assert.deepEqual(view.economics.costReport?.lines.map(x=>x.amounts.TOTAL),[225,20,55]);
  assert.equal(view.economics.costReport?.total.TOTAL,300);
  assert.equal(view.economics.expenseBreakdown.reduce((sum,row)=>sum+row.amount!,0),300);
  assert.deepEqual(view.expenseRows.filter(x=>x.source==="PERCENTAGE").map(x=>x.labor?.basis).sort(),["1000","1000","500"]);
  const repeat = await getProjectEconomics("p",data(),{payments,stockMovements},{...admin,roles:["DIRECTOR"]});
  assert.deepEqual(repeat,result);
  for(const roles of [["ACCOUNTANT"],["PROCUREMENT"],["MANAGER","ACCOUNTANT"],["ENGINEER"],["WORKER"],["MOUNTER"]] as Role[][]){
    const actor={id:"a",roles};
    const safe=projectCostView(actor,result,stock);
    assert.ok(!JSON.stringify(safe).includes("Исполнитель"));
    assert.equal(safe.economics.costReport,undefined);
    assert.equal((await getProjectEconomics("p",data(),{payments,stockMovements},actor))?.details,undefined);
  }
});
test("Неполная история не превращается в ноль и не портит известные строки",async()=>{
  const result=await getProjectEconomics("p",data(true),{payments,stockMovements},admin);
  assert.ok(result?.details);
  const report=costReport([product,second],[...stock,...result.details.accruals]);
  assert.equal(report.total.TOTAL,null);
  assert.equal(report.lines[0].amounts.TOTAL,225);
  assert.equal(result.margin,null);
  assert.equal(result.actualTotal,null);
});
