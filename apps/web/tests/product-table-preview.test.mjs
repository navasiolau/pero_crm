import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsx/package.json"))("esbuild");
const { chromium } = require("@playwright/test");
const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
test("Миниатюры в таблицах изделий и проектов на компьютере и телефоне", async () => {
  const bundle = await build({ stdin: { contents: `
    import React from "react";import {createRoot} from "react-dom/client";
    import { ProjectsTable } from "@/app/(app)/projects/projects-table";
    import { ProductsTable } from "@/app/(app)/products/products-table";
    const rows=["Шкаф в прихожей","Тумба под раковину","Комод"].map((title,i)=>({
      id:"p"+i,title,number:"205."+(i+1),status:"DESIGN",projectId:"order",projectNumber:"205",projectTitle:"Скрытое название",
      engineerName:"Инженер",clientName:"Заказчик",quantity:2,expectedPrice:"1000",currency:"BYN",
      sketchFile:i===1?null:{id:i?"missing":"good",fileName:"photo.jpg",mimeType:"image/jpeg",hasThumb:true}
    }));
    const root=createRoot(document.querySelector("main"));
    window.draw=showAmount=>root.render(<ProductsTable products={rows} total={3} page={1} pageSize={10} showAmount={showAmount}/>);
    const projects=rows.map((row,i)=>({
      id:"order-"+i,number:String(205+i),title:["Кухня в загородном доме","Мебель для гостиной","Детская комната https://example.test/"+"a".repeat(420)][i],
      stage:["IN_WORK","CONTRACT","DONE"][i],stageChangedAt:new Date().toISOString(),
      clientName:i===2?"Заказчик с длинным именем и фамилией":"Заказчик",managerName:"Менеджер проекта",
      productsCount:3,totalPrice:"6000",currency:"BYN",hasMaterialShortage:i===1,
      coverFile:i===1?null:{id:i?"missing-cover":"cover",fileName:"cover.jpg",mimeType:"image/jpeg",hasThumb:true}
    }));
    window.drawProjects=showAmount=>root.render(<ProjectsTable projects={projects} total={23} page={3}
      pageSize={10} showAmount={showAmount} onOpen={id=>window.opened.push(id)}/>);
    window.draw(true);
  `,resolveDir:web,loader:"tsx"},bundle:true,write:false,platform:"browser",format:"iife",jsx:"automatic",
    tsconfig:path.join(web,"tsconfig.json"),define:{"process.env.NODE_ENV":'"production"'},
    plugins:[{name:"table-boundary",setup(b){
      const mods={
        "next/navigation":"export const useRouter=()=>({push:url=>window.opened.push(url)});",
        "next/link":"export default function Link(props){return <a {...props}/>}",
        "@/lib/list-params":'export const useListParams=()=>({get:()=>"",set(values){window.lastSort=values},query:"view=table&page=3"});',
      };
      b.onResolve({filter:/^(next\/(link|navigation)|@\/lib\/list-params)$/},args=>({path:args.path,namespace:"mock"}));
      b.onLoad({filter:/.*/,namespace:"mock"},args=>({contents:mods[args.path],loader:"jsx",resolveDir:web}));
    }}]});
  const from=path.join(web,"src/app/globals.css");
  const css=await postcss([require("@tailwindcss/postcss")({base:web,optimize:true})]).process(await readFile(from,"utf8"),{from});
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage({viewport:{width:1366,height:700}});
    page.setDefaultTimeout(5000);
    await page.route("http://localhost:3199/**",route=>{
      const url=new URL(route.request().url());
      if(url.pathname==="/products")return route.fulfill({contentType:"text/html",body:'<style>'+css.css+' body{font-family:Arial,sans-serif}</style><main class="p-4"></main>'});
      if(["/api/files/good","/api/files/cover"].includes(url.pathname) && url.search==="?preview=card")return route.fulfill({contentType:"image/svg+xml",
        body:'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect x="11" y="2" width="42" height="44" fill="#caa384"/><path d="M32 2v44M11 33h42M27 18v6M37 18v6" stroke="#674a32"/></svg>'});
      return route.fulfill({status:404});
    });
    await page.goto("http://localhost:3199/products");
    await page.evaluate(()=>{window.opened=[];document.addEventListener("click",event=>event.preventDefault(),true);});
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const names=await page.getByRole("columnheader").allTextContents();
    assert.deepEqual(names.map(x=>x.trim()),["Номер","Изображение","Проект","Статус","Название","Клиент","Инженер","Количество","Цена за 1 шт.","Сумма"]);
    for(const width of [1366,390]){
      await page.setViewportSize({width,height:800});
      const photo=page.getByRole("link",{name:"Открыть изделие 205.1"});
      const img=photo.locator("img");
      await img.waitFor();
      await img.evaluate(el=>el.decode());
      assert.equal(await img.getAttribute("loading"),"lazy");
      const box=await img.boundingBox();
      assert.deepEqual([box.width,box.height],[64,48]);
      assert.match(await photo.getAttribute("href"),/^\/products\/p0\?returnTo=/);
      await photo.click();
      const project=page.locator('a[href="/projects/order"]:visible').first();
      assert.equal((await project.innerText()).replace("Проект","").trim(),"205");
      await project.click();
      assert.deepEqual(await page.evaluate(()=>window.opened),[]);
      assert.equal(await page.getByText("Скрытое название",{exact:false}).count(),0);
      assert.equal(await page.getByRole("img",{name:"Эскиз не загрузился"}).count(),1);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.PERO_QA_SCREENSHOTS)await page.screenshot({path:path.join(process.env.PERO_QA_SCREENSHOTS,"table-"+width+".png"),fullPage:true});
    }
    await page.evaluate(()=>window.draw(false));
    await page.getByText("Цена за 1 шт.",{exact:true}).first().waitFor({state:"detached"});
    assert.equal(await page.getByText(/BYN/).count(),0);
    await page.setViewportSize({width:1366,height:700});
    await page.evaluate(()=>window.drawProjects(true));
    await page.getByRole("columnheader",{name:"Сумма проекта"}).waitFor();
    assert.deepEqual((await page.getByRole("columnheader").allTextContents()).map(s=>s.trim()),
      ["Номер","Изображение","Название","Статус","Клиент","Изделий","Менеджер","Сумма проекта"]);
    const table=page.locator('[data-slot="table-container"]:visible');
    const status=table.getByRole("columnheader",{name:"Статус"});
    const longTitle=table.locator("tbody tr").nth(2).locator("td").nth(2);
    const fullTitle=await longTitle.innerText();
    assert.ok(fullTitle.length>420);
    assert.equal(await longTitle.locator("[title]").getAttribute("title"),fullTitle);
    // Ширина таблицы с учётом боковой панели и отступов CRM.
    for(const width of [1920,1366,1024]){
      await page.setViewportSize({width,height:800});
      await page.locator("main").evaluate(el=>{el.style.marginLeft="282px";});
      const box=await table.boundingBox(),heading=await status.boundingBox();
      assert.ok(heading.x+heading.width<=box.x+box.width+1,"Статус должен быть видим без прокрутки");
      assert.ok(await longTitle.evaluate(cell=>cell.offsetHeight<90),"Длинная ссылка не должна растягивать строку");
      assert.match(await table.locator("tbody tr").nth(2).locator("td").nth(3).innerText(),/Завершён · \d+ дн\./);
    }
    await page.locator("main").evaluate(el=>{el.style.marginLeft="";});
    await status.getByRole("button").click();
    assert.deepEqual(await page.evaluate(()=>window.lastSort),{sort:"stage",dir:"asc",page:null});
    for(const width of [1366,390]){
      await page.setViewportSize({width,height:800});
      const photo=page.getByRole("link",{name:"Открыть проект 205",exact:true});
      const img=photo.locator("img");
      await img.waitFor();
      await img.evaluate(el=>el.decode());
      assert.equal(await img.getAttribute("src"),"/api/files/cover?preview=card");
      assert.equal(await img.getAttribute("loading"),"lazy");
      const box=await img.boundingBox();
      assert.deepEqual([box.width,box.height],[64,48]);
      const link=new URL(await photo.getAttribute("href"),page.url());
      assert.equal(link.pathname,"/projects/order-0");
      assert.equal(link.searchParams.get("returnTo"),"/projects?view=table&page=3");
      await photo.click();
      assert.deepEqual(await page.evaluate(()=>window.opened),[]);
      const empty=page.getByRole("link",{name:"Открыть проект 206",exact:true});
      assert.equal(await empty.locator("img").count(),0);
      await empty.locator('[aria-label="Нет обложки"]').waitFor();
      await page.getByRole("img",{name:"Обложка не загрузилась",exact:true}).waitFor();
      if(width===390){
        const mobileTitle=page.locator('[data-slot="mobile-list-card"]').nth(2).locator("[title]").first();
        assert.equal(await mobileTitle.getAttribute("title"),fullTitle);
        assert.ok(await mobileTitle.evaluate(el=>el.clientHeight<=2*parseFloat(getComputedStyle(el).lineHeight)+1));
      }
      assert.equal(await page.getByText("Нехватка материалов",{exact:true}).filter({visible:true}).count(),1);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.PERO_QA_SCREENSHOTS)await page.screenshot({path:path.join(process.env.PERO_QA_SCREENSHOTS,"projects-"+width+".png"),fullPage:true});
    }
    await page.evaluate(()=>window.drawProjects(false));
    await page.getByText("Сумма проекта",{exact:true}).first().waitFor({state:"detached"});
    assert.equal(await page.getByText(/BYN/).count(),0);
    await page.setViewportSize({width:1366,height:700});
    await page.getByRole("cell",{name:"Мебель для гостиной"}).click();
    assert.deepEqual(await page.evaluate(()=>window.opened),["order-1"]);
  }finally{await browser.close();}
});
