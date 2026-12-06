import assert from "node:assert/strict";
import test from "node:test";
import { createRequire, Module } from "node:module";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PrismaClient, Role } from "@prisma/client";
import { getProductPercentageView } from "../src/server/product-percentage-pay/queries";
import { getOwnProductPercentageTotals } from "../src/server/product-percentage-pay/personal-payment";
import type { ProductPercentageSectionView } from "../src/lib/product-percentage-view";
import { fixtureModel } from "./helpers/visibility-fixture";

type ViewReader = Parameters<typeof getProductPercentageView>[2];

test("открытый монтаж показывает свою сумму по сохранённой ставке и сохраняет приоритет начисления", async () => {
  const config = { kind: "INSTALLATION", ratePercent: "1.25" as string | null, revision: 1 };
  const product = {
    id: "p", projectId: "project", status: "INSTALLATION", quantity: 3, expectedPrice: "1000" as string | null,
    project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [],
    engineerId: null, engineer: null, assemblerId: null, assembler: null,
    mounterId: "assigned", mounter: { name: "Назначенный монтажник", active: true, roles: ["MOUNTER"] },
    percentageConfigs: [config], statusHistory: [] as { fromStatus: string; toStatus: string }[],
  };
  const payroll: Parameters<typeof fixtureModel>[0] = [];
  const db = { task: fixtureModel([]), productPercentageParticipant: fixtureModel([]), product: { findFirst: async () => product },
    user: fixtureModel([]), payrollEntry: fixtureModel(payroll) } as unknown as ViewReader;
  const assigned = { id: "assigned", roles: ["MOUNTER"] as const };
  const outsider = { id: "other", roles: ["MOUNTER"] as const };
  const view = async (actor: { id: string; roles: readonly ("MOUNTER" | "MANAGER" | "WORKER")[] }) =>
    (await getProductPercentageView({ id: actor.id, roles: [...actor.roles] }, product.id, db)).sections.INSTALLATION;

  const local = await view(assigned);
  assert.equal(local.ownMember?.amount, "38.00");
  assert.equal(local.ownMember?.amount, (await view({ id: "manager", roles: ["MANAGER"] })).total);
  assert.deepEqual(local.members, []);
  for (const field of ["ratePercent", "currentRatePercent", "price", "unitPrice", "productTotal"] as const) {
    assert.equal(local[field], null, field);
  }
  assert.equal((await view(outsider)).ownMember, null);
  assert.equal((await view({ id: assigned.id, roles: ["WORKER"] })).ownMember, null);
  product.mounter.active = false;
  assert.equal((await view(assigned)).ownMember, null);
  product.mounter.active = true;

  config.ratePercent = null;
  assert.equal((await view(assigned)).ownMember, null);
  config.ratePercent = "0";
  product.expectedPrice = null;
  assert.equal((await view(assigned)).ownMember?.amount, "0.00");
  config.ratePercent = "1.25";
  assert.equal((await view(assigned)).ownMember, null);
  product.expectedPrice = "1000";

  payroll.push({ userId: assigned.id, user: { name: product.mounter.name }, productId: product.id,
    projectId: product.projectId, scheme: "PRODUCT_PERCENT_INSTALLATION", amount: "70.00", currency: "RUB", bynAmount: null });
  assert.equal((await view(assigned)).ownMember, null);
  Object.assign(payroll[0], { currency: "BYN" });
  assert.equal((await view(assigned)).ownMember?.amount, "70.00");

  product.mounterId = outsider.id;
  product.mounter.name = "Новый монтажник";
  product.statusHistory.push({ fromStatus: "DONE", toStatus: "INSTALLATION" });
  assert.equal((await view(assigned)).ownMember?.amount, "70.00");
  assert.equal((await view(outsider)).ownMember, null);
  product.status = "DONE";
  assert.equal((await view(outsider)).ownMember, null);
  assert.equal((await view(assigned)).ownMember?.amount, "70.00");
});

test("доска пакетно складывает суммы назначенных этапов и скрывает закрытый этап нового исполнителя", async () => {
  const person = { id: "assigned", name: "Исполнитель", roles: ["ENGINEER", "WORKER", "MOUNTER"] as Role[], active: true };
  const stranger = { id: "other", name: "Другой исполнитель", roles: ["ENGINEER"] as Role[], active: true };
  const project = { id: "project", stage: "IN_WORK", currency: "BYN", deletedAt: null };
  const product = {
    id: "open", projectId: project.id, project, status: "DESIGN", expectedPrice: "1000", quantity: 3,
    engineerId: person.id, engineer: person, assemblerId: person.id, assembler: person,
    mounterId: person.id, mounter: person, stagePayPools: [], statusHistory: [],
    percentageConfigs: [
      { kind: "ENGINEERING", ratePercent: "5" }, { kind: "ASSEMBLY", ratePercent: "4" },
      { kind: "INSTALLATION", ratePercent: "1.25" },
    ],
    percentageCompletions: [],
  };
  const settledEngineering = [{ kind: "ENGINEERING", state: "SETTLED", reason: null }];
  const products = fixtureModel([
    product,
    { ...product, id: "assigned-later", projectId: "second-project", project: { ...project, id: "second-project" },
      status: "PRODUCTION", percentageCompletions: settledEngineering },
    { ...product, id: "former", status: "PRODUCTION", percentageCompletions: settledEngineering,
      engineerId: stranger.id, engineer: stranger, assemblerId: null, assembler: null, mounterId: null, mounter: null },
    { ...product, id: "deleted", deletedAt: new Date() },
    { ...product, id: "zero", percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "0" }] },
    { ...product, id: "unfinished-skip", status: "PRODUCTION", assemblerId: null, mounterId: null,
      percentageCompletions: [{ kind: "ENGINEERING", state: "SKIPPED_ONCE", reason: "Ставка не задана при первом завершении" }] },
    { ...product, id: "permanent-skip", status: "PRODUCTION", assemblerId: null, mounterId: null,
      percentageCompletions: [{ kind: "ENGINEERING", state: "SKIPPED_ONCE", reason: "Сотрудник не назначен при завершении" }] },
  ]);
  const entry = { userId: person.id, user: person, productId: "assigned-later", projectId: "second-project",
    scheme: "PRODUCT_PERCENT_ASSEMBLY", amount: "70", currency: "BYN", bynAmount: null };
  const payroll = fixtureModel([
    entry, { ...entry, amount: "-2.25" }, { ...entry, projectId: project.id, amount: "999" },
    { ...entry, productId: "former", projectId: project.id, scheme: "PRODUCT_PERCENT_ENGINEERING", amount: "300" },
    { ...entry, userId: stranger.id, user: stranger, scheme: "PRODUCT_PERCENT_ENGINEERING", amount: "900" },
  ]);
  let payrollReads = 0;
  const db = { task: fixtureModel([]), productPercentageParticipant: fixtureModel([]), product: products,
    payrollEntry: { findMany: (query: Parameters<typeof payroll.findMany>[0]) => {
      payrollReads++;
      return payroll.findMany(query);
    } },
  } as unknown as Parameters<typeof getOwnProductPercentageTotals>[2];
  const ids = ["open", "assigned-later", "former", "deleted", "zero", "unfinished-skip", "permanent-skip"];
  assert.deepEqual(await getOwnProductPercentageTotals(person, ids, db), new Map([
    ["open", "208.00"], ["assigned-later", "105.75"], ["zero", "0.00"], ["unfinished-skip", "50.00"],
  ]));
  assert.equal(payrollReads, 1);
  assert.deepEqual(await getOwnProductPercentageTotals(stranger, ids, db), new Map());
});

test("историческая отметка без начисления оставляет назначенному инженеру расчёт по сохранённой ставке", async () => {
  const engineer = { id: "current", name: "Инженер", roles: ["ENGINEER"] as Role[], active: true };
  const former = { ...engineer, id: "former", name: "Прежний инженер" };
  const product = {
    id: "legacy", projectId: "project", project: { id: "project", stage: "IN_WORK", currency: "BYN" },
    status: "INSTALLATION", quantity: 3, expectedPrice: "1000", noModel: false, files: [],
    engineerId: engineer.id, engineer, assemblerId: null, assembler: null, mounterId: null, mounter: null,
    stagePayPools: [], statusHistory: [{ fromStatus: null, toStatus: "PRODUCTION" }],
    percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "5", revision: 1 }],
    percentageCompletions: [{ kind: "ENGINEERING", state: "LEGACY_PROTECTED", recipientId: null, shares: [],
      reason: "Этап пройден до прямых долей или уже оплачен прежним способом", productCurrency: "BYN" }],
  };
  const ledger: Parameters<typeof fixtureModel>[0] = [];
  const db = { task: fixtureModel([]), productPercentageParticipant: fixtureModel([]),
    product: { ...fixtureModel([product]), findFirst: async () => product }, user: fixtureModel([]),
    payrollEntry: fixtureModel(ledger),
  } as unknown as ViewReader;
  const card = async (viewer: { id: string; roles: Role[] }) =>
    (await getProductPercentageView(viewer, product.id, db)).sections.ENGINEERING;
  const board = async (viewer: typeof engineer) =>
    (await getOwnProductPercentageTotals(viewer, [product.id], db)).get(product.id);

  assert.equal((await card(engineer)).ownMember?.amount, "50.00");
  assert.equal((await card(engineer)).ratePercent, null);
  assert.equal((await card({ id: "manager", roles: ["ADMIN"] })).total, "50.00");
  assert.equal(await board(engineer), "50.00");
  assert.equal((await card(former)).ownMember, null);
  assert.equal(await board(former), undefined);

  ledger.push({ userId: former.id, user: former, productId: product.id, projectId: product.projectId,
    scheme: "PRODUCT_PERCENT_ENGINEERING", amount: "70", bynAmount: null, currency: "BYN" });
  assert.equal((await card(engineer)).ownMember, null);
  assert.equal(await board(engineer), undefined);
  assert.equal((await card(former)).ownMember?.amount, "70.00");
  assert.equal(await board(former), undefined);

  Object.assign(ledger[0], { productId: null, scheme: "PERCENT_PROJECT" });
  assert.equal((await card(engineer)).ownMember, null);
  assert.equal(await board(engineer), undefined);

  ledger.pop();
  product.status = "DONE";
  assert.equal((await card(engineer)).ownMember, null);
  assert.equal(await board(engineer), undefined);
});

test("DONE закрывает поля процента и получателя уже в серверной проекции",async()=>{
 const product={id:"p",status:"DONE",quantity:3,expectedPrice:"1000",project:{currency:"BYN"},noModel:false,files:[],stagePayPools:[],percentageCompletions:[],engineerId:null,engineer:null,assemblerId:null,assembler:null,mounterId:null,mounter:null,percentageConfigs:[]};
 const db={task:{findMany:async()=>[]},productPercentageParticipant:{findMany:async()=>[]},product:{findFirst:async()=>product},user:{findMany:async()=>[]},payrollEntry:{findMany:async()=>[]}} as unknown as ViewReader;
 assert.ok(Object.values((await getProductPercentageView({id:"m",roles:["MANAGER"]},"p",db)).sections).every(section=>section.canManage===false));
});

// Прогноз DRAFT считается без назначенного: нужны только ставка и цена.
test("прогноз DRAFT виден до назначения по ставке и цене", async () => {
  const product = { id: "p", quantity: 3, expectedPrice: "1000", project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [], engineerId: null, engineer: null, assemblerId: null, assembler: null, mounterId: null, mounter: null, percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "5", revision: 1 }, { kind: "ASSEMBLY", ratePercent: "4", revision: 1 }, { kind: "INSTALLATION", ratePercent: "1.25", revision: 1 }] };
  const db = { task: { findMany: async () => [] }, productPercentageParticipant: { findMany: async () => [] }, product: { findFirst: async () => product }, user: { findMany: async () => [] }, payrollEntry: { findMany: async () => [] } } as unknown as ViewReader;
  const view = await getProductPercentageView({ id: "manager", roles: ["MANAGER"] }, "p", db);
  // v4 округляет вверх до целого: 1000×3×1.25% = 37.5 → 38.00.
  assert.deepEqual(Object.values(view.sections).map((s) => s.total), ["50.00", "120.00", "38.00"]);
});

test("назначенные видят свои суммы до начисления, менеджер видит ставки", async () => {
  const product = { id: "p", quantity: 3, expectedPrice: "1000", project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [], engineerId: "eng", engineer: { name: "Инженер", active: true, roles: ["ENGINEER"] }, assemblerId: "worker1", assembler: { name: "Сборщик", active: true, roles: ["WORKER"] }, mounterId: null, mounter: null, percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "5", revision: 1 }, { kind: "ASSEMBLY", ratePercent: "4", revision: 1 }, { kind: "INSTALLATION", ratePercent: "7", revision: 1 }] };
  const db = { task: { findMany: async () => [] }, productPercentageParticipant: { findMany: async () => [] }, product: { findFirst: async () => product }, user: { findMany: async () => [] }, payrollEntry: { findMany: async () => [] } } as unknown as ViewReader;
  const field = await getProductPercentageView({ id: "worker1", roles: ["WORKER"] }, "p", db);
  const assembly = field.sections.ASSEMBLY;
  assert.equal(assembly.ratePercent, null);
  assert.equal(assembly.unitPrice, null);
  assert.equal(assembly.productTotal, null);
  assert.deepEqual(assembly.members, []);
  assert.equal(assembly.total, "120.00");
  assert.equal(assembly.assignee?.name, "Сборщик");
  const eng = field.sections.ENGINEERING;
  assert.equal(eng.ratePercent, null);
  assert.deepEqual(eng.members, []);
  assert.equal(eng.total, null);
  assert.equal(eng.assignee?.name, "Инженер");
  const engineering = (await getProductPercentageView({ id: "eng", roles: ["ENGINEER"] }, "p", db)).sections.ENGINEERING;
  assert.equal(engineering.total, "50.00");
  assert.equal(engineering.ratePercent, null);
  // Для этапа без назначения сотрудник видит только строку назначения.
  const forecast = field.sections.INSTALLATION;
  assert.equal(forecast.assignee, null);
  assert.equal(forecast.total, null);
  const manager = await getProductPercentageView({ id: "manager", roles: ["MANAGER"] }, "p", db as unknown as Pick<PrismaClient, "product" | "task" | "productPercentageParticipant" | "user" | "payrollEntry">);
  assert.equal(manager.sections.ASSEMBLY.ratePercent, "4");
  assert.equal(manager.sections.ASSEMBLY.total, "120.00");
});

test("поздняя ставка пропущенной сборки видна назначенному сборщику", async () => {
  const skipped = { kind: "ASSEMBLY", state: "SKIPPED_ONCE", completedAt: new Date(0), reason: "no-rate", priceSnapshot: null, ratePercentSnapshot: null, productCurrency: "BYN", payrollCurrency: null, calculationVersion: 4, shares: [] };
  const product = { id: "p", quantity: 3, expectedPrice: "1000", project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [skipped], engineerId: null, engineer: null, assemblerId: "worker1", assembler: { name: "Сборщик", active: true, roles: ["WORKER"] }, mounterId: null, mounter: null, percentageConfigs: [{ kind: "ASSEMBLY", ratePercent: "4", revision: 2 }] };
  const db = { task: { findMany: async () => [] }, productPercentageParticipant: { findMany: async () => [] }, product: { findFirst: async () => product }, user: { findMany: async () => [] }, payrollEntry: { findMany: async () => [] } } as unknown as ViewReader;
  const field = await getProductPercentageView({ id: "worker1", roles: ["WORKER"] }, "p", db);
  assert.equal(field.sections.ASSEMBLY.total, "120.00");
  assert.equal(field.sections.ASSEMBLY.assignee?.name, "Сборщик");
  assert.deepEqual(field.sections.ASSEMBLY.members, []);
  const stranger = await getProductPercentageView({ id: "other", roles: ["WORKER"] }, "p", db);
  assert.equal(stranger.sections.ASSEMBLY.total, null);
  assert.deepEqual(stranger.sections.ASSEMBLY.members, []);
});

test("прежний инженер видит своё начисление готового изделия с корректировками", async () => {
  const product = { id: "p", status: "DONE", quantity: 3, expectedPrice: "1000", projectId: "project",
    project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [],
    engineerId: "new", engineer: { name: "Новый инженер", active: true, roles: ["ENGINEER"] },
    assemblerId: null, assembler: null, mounterId: null, mounter: null,
    percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "4", revision: 1 }] };
  const personal = { userId: "old", user: { name: "Прежний инженер" }, productId: "p", projectId: "project",
    scheme: "PRODUCT_PERCENT_ENGINEERING", currency: "BYN", bynAmount: null };
  const db = { task: fixtureModel([]), productPercentageParticipant: fixtureModel([]), product: { findFirst: async () => product },
    user: fixtureModel([]), payrollEntry: fixtureModel([
      { ...personal, amount: "75.00" },
      { ...personal, amount: "5.00" },
      { ...personal, amount: "-2.25" },
      { ...personal, productId: "other-product", amount: "999" },
      { ...personal, productId: null, scheme: "PERCENT_PROJECT", amount: "999" },
      { ...personal, userId: "other", amount: "999" },
    ]) } as unknown as ViewReader;
  const { ENGINEERING: section } = (await getProductPercentageView({ id: "old", roles: ["ENGINEER"] }, "p", db)).sections;
  assert.equal(section.assignee?.name, "Новый инженер");
  assert.deepEqual(section.ownMember, { userId: "old", name: "Прежний инженер", amount: "77.75" });
  assert.equal(section.total, "77.75");
  assert.deepEqual(section.members, []);
  for (const id of ["new", "stranger"]) {
    const view = await getProductPercentageView({ id, roles: ["ENGINEER"] }, "p", db);
    assert.equal(view.sections.ENGINEERING.total, null);
    assert.equal(view.sections.ENGINEERING.ownMember, null);
    assert.equal(view.sections.ENGINEERING.assignee?.name, "Новый инженер");
  }
});

test("пустая доля пропущенного начисления допускает расчёт назначенному инженеру", async () => {
  const skipped = { kind: "ENGINEERING", state: "SKIPPED_ONCE", completedAt: new Date(0), reason: "no-rate", priceSnapshot: null, ratePercentSnapshot: null, productCurrency: "BYN", payrollCurrency: null, calculationVersion: 4, shares: [{ userId: "eng", userNameSnapshot: "Инженер", shareUnits: 1000000, amount: null }] };
  const product = { id: "p", quantity: 2, expectedPrice: "500", project: { currency: "BYN" }, noModel: false, files: [], stagePayPools: [], percentageCompletions: [skipped], engineerId: "eng", engineer: { name: "Инженер", active: true, roles: ["ENGINEER"] }, assemblerId: null, assembler: null, mounterId: null, mounter: null, percentageConfigs: [{ kind: "ENGINEERING", ratePercent: "2", revision: 2 }] };
  const db = { task: { findMany: async () => [] }, productPercentageParticipant: { findMany: async () => [] }, product: { findFirst: async () => product }, user: { findMany: async () => [] }, payrollEntry: { findMany: async () => [] } } as unknown as ViewReader;
  const field = await getProductPercentageView({ id: "eng", roles: ["ENGINEER"] }, "p", db);
  assert.equal(field.sections.ENGINEERING.total, "10.00");
  const stranger = await getProductPercentageView({ id: "other", roles: ["ENGINEER"] }, "p", db);
  assert.equal(stranger.sections.ENGINEERING.total, null);
});
const customRequire = createRequire(import.meta.url);
function inject(name: string, exp: Record<string, unknown>) {
  const file = customRequire.resolve(name);
  const stub = new Module(file);
  (stub as unknown as { filename: string }).filename = file;
  (stub as unknown as { loaded: boolean }).loaded = true;
  stub.exports = exp;
  (customRequire.cache as unknown as Record<string, Module>)[file] = stub;
}
inject("../src/auth", { auth: async () => ({ user: { id: "viewer", roles: ["MANAGER"] } }) });
inject("next/navigation", { redirect() { throw Error("DENIED"); }, useRouter: () => ({ refresh() { throw Error("REFRESH"); } }) });
inject("../src/components/product-inline-provider", { useOptionalProductInline: () => null });
inject("../src/lib/independent-product-percentage-action", { invokeProductPercentagePatch() { throw Error("WRITE"); } });
inject("../src/server/product-percentage-pay/actions", { retryProductPercentageAction() { throw Error("WRITE"); } });
(globalThis as unknown as { React: typeof React }).React = React;
const { SinglePercentageRow } = customRequire("../src/app/(app)/products/[id]/product-percentage-panel") as typeof import("../src/app/(app)/products/[id]/product-percentage-panel");
function sectionFixture(overrides: Partial<ProductPercentageSectionView> = {}): ProductPercentageSectionView {
  return { kind: "ASSEMBLY", state: "DRAFT", hasConfiguration: true, ratePercent: "4", currentRatePercent: "4", price: "1000.00", unitPrice: "1000.00", quantity: 3, calculationVersion: 4, productCurrency: "BYN", payrollCurrency: null, total: "120.00", members: [{ userId: "worker1", name: "Сборщик", shareUnits: 1000000, amount: "120.00" }], revision: 1, canManage: false, canTransfer: false, ownMember: { userId: "worker1", name: "Сборщик", amount: "120.00" }, legacyPaidSummary: null, skippedSnapshot: null, transferCandidates: [], assignee: { userId: "worker1", name: "Сборщик", active: true, eligible: true }, ...overrides };
}
test("сумма открытого монтажа выведена в прежней строке «Оплата»", () => {
  const fieldHtml = renderToStaticMarkup(React.createElement(SinglePercentageRow, {
    productId: "p", kind: "INSTALLATION", canManage: false, canViewAll: false, candidates: [],
    section: sectionFixture({ kind: "INSTALLATION", ratePercent: null, currentRatePercent: null,
      price: null, unitPrice: null, productTotal: null, total: "38.00", members: [],
      ownMember: { userId: "mounter", name: "Монтажник", amount: "38.00" },
      assignee: { userId: "mounter", name: "Монтажник", active: true, eligible: true } }),
  }));
  assert.match(fieldHtml, /Оплата:/);
  assert.match(fieldHtml, /38(?:\s|&nbsp;)*BYN/);
  assert.doesNotMatch(fieldHtml, /Расчётная сумма|Процент, %|<input/);
});
test("поле видит строки без %, менеджер видит карточки и подсветку null", () => {
  const fieldHtml = renderToStaticMarkup(React.createElement(SinglePercentageRow, { productId: "p", kind: "ASSEMBLY", section: { ...sectionFixture(), ratePercent: null, currentRatePercent: null, price: null, unitPrice: null, productTotal: null }, canManage: false, canViewAll: false, candidates: [] }));
  assert.match(fieldHtml, /Сборщик:/);
  assert.match(fieldHtml, /Сборщик<\/span>/);
  assert.match(fieldHtml, /Оплата:/);
  assert.match(fieldHtml, /120/);
  assert.doesNotMatch(fieldHtml, /Процент/);
  assert.doesNotMatch(fieldHtml, /увеличить на/);
  assert.doesNotMatch(fieldHtml, /<select/);
  // Чужая строка: только имя, без оплаты и без %.
  const strangerHtml = renderToStaticMarkup(React.createElement(SinglePercentageRow, { productId: "p", kind: "INSTALLATION", section: sectionFixture({ kind: "INSTALLATION", ratePercent: null, currentRatePercent: null, price: null, unitPrice: null, productTotal: null, total: null, members: [], ownMember: null, assignee: { userId: "other", name: "Чужой", active: true, eligible: true } }), canManage: false, canViewAll: false, candidates: [] }));
  assert.match(strangerHtml, /Чужой/);
  assert.doesNotMatch(strangerHtml, /Оплата/);
  assert.doesNotMatch(strangerHtml, /Процент/);
  const managerHtml = renderToStaticMarkup(React.createElement(SinglePercentageRow, { productId: "p", kind: "ASSEMBLY", section: sectionFixture(), canManage: true, canViewAll: true, candidates: [] }));
  assert.match(managerHtml, /Процент/);
  assert.match(managerHtml, /Сумма:/);
  const nullRateHtml = renderToStaticMarkup(React.createElement(SinglePercentageRow, { productId: "p", kind: "ASSEMBLY", section: sectionFixture({ ratePercent: null, currentRatePercent: null, total: null, members: [], ownMember: null }), canManage: true, canViewAll: true, candidates: [] }));
  assert.match(nullRateHtml, /Ставка не задана/);
  assert.match(nullRateHtml, /Сумма: —/);
});
