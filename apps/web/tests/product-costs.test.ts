import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma, type Role } from "@prisma/client";
import { getProductCosts } from "../src/server/finance/product-costs";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProductSinglePage } from "../src/app/(app)/products/[id]/product-overview";

test("Раздел финансов недоступен до обращения к базе даже при объединении ролей", async()=>{
  const locked = new Proxy({} as Parameters<typeof getProductCosts>[2], { get: () => { throw Error("Нет доступа"); } });
  for (const roles of [["MANAGER"],["ACCOUNTANT"],["PROCUREMENT"],["ENGINEER","MANAGER","ACCOUNTANT"],["WORKER"],["MOUNTER"]] as Role[][]) {
    assert.equal(await getProductCosts({id:"test", roles},"product",locked),null);
  }
});

test("Фактические расходы позиции не включают общие затраты и соседнее изделие",async()=>{
  const d=(value:number)=>new Prisma.Decimal(value);
  const product={id:"p",projectId:"order",number:"15.1",quantity:3,expectedPrice:d(20.1),project:{currency:"BYN"}};
  const common={createdAt:new Date(),scheme:"PIECE",amount:d(5),currency:"BYN",user:{name:"Сотрудник"}};
  const none={findMany:async()=>[]};
  const db={product:{findFirst:async()=>product},work:none,stockMovement:none,productStageSettlement:none,
    productPercentageCompletion:none,payrollEntry:{findMany:async()=>[
      {...common,id:"a",product},{...common,id:"b",product:{...product,id:"b"}},
      {...common,id:"other",product:null},{...common,id:"wrong",product:{...product,projectId:"another"}},
    ]}} as unknown as Parameters<typeof getProductCosts>[2];
  for(const roles of [["ADMIN"],["DIRECTOR"]] as Role[][]){
    const costs=await getProductCosts({id:"actor",roles},product.id,db);
    assert.ok(costs);
    assert.deepEqual([costs.price,costs.actual,costs.balance],[60.3,5,55.3]);
    assert.deepEqual(costs.rows.map(row=>row.sourceId),["a"]);
  }
});

test("Секция финансов следует за материалами перед журналом",()=>{
  Object.assign(globalThis, {React});
  const page=renderToStaticMarkup(createElement(ProductSinglePage,{overview:null,documents:null,assembly:null,installation:null,
    works:null,materials:"Список материалов",finance:"Расшифровка",journal:"Записи журнала"}));
  assert.ok(page.indexOf("Список материалов") < page.indexOf("Расшифровка") && page.indexOf("Расшифровка") < page.indexOf("Записи журнала"));
});
