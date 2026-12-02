import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import type { PrismaClient, ProductStatus, Role } from "@prisma/client";
import { PRODUCT_STATUSES, visibleProductStatuses } from "../src/lib/product-statuses";
import { engineerFixture, fixtureModel, type FixtureRow } from "./helpers/visibility-fixture";
import { fileVisibilityWhere, operationalProductWhere, productEditWhere, taskExecutionWhere, taskVisibilityWhere } from "../src/server/access/visibility";
import { resolveUploadContext } from "../src/server/files/upload-context";
import { matches } from "./helpers/visibility-fixture";
import type { TaskTransaction } from "../src/server/tasks/transaction";

const fixture = engineerFixture(), parent = fixture.projects[0], actorId = "unassigned";
const sample = fixture.products[0];
const assigneeId = "other";
const description = "Корпус: дуб";
const products = PRODUCT_STATUSES.map(({ id }): FixtureRow => ({ ...sample, id, number: "119-" + id, title: id, status: id,
  project: parent, projectId: parent.id, engineerId: "other", assemblerId: assigneeId,
  assembler: { active: true, roles: ["WORKER"] }, mounterId: assigneeId, description, initialPrice: 75,
  tasks: [], works: [], files: [], percentageConfigs: [] }));
fixture.products.splice(0, fixture.products.length, ...products); parent.products = fixture.products;
const db = { ...fixture.db, work: fixtureModel([]) } as unknown as PrismaClient;
let queries: typeof import("../src/server/products/queries"), projects: typeof import("../src/server/projects/queries");
let mutations: typeof import("../src/server/products/core");
before(async () => {
  (globalThis as { prisma?: PrismaClient }).prisma = db;
  queries = await import("../src/server/products/queries"); projects = await import("../src/server/projects/queries");
  mutations = await import("../src/server/products/core");
});

const cases: { roles: Role[]; statuses: ProductStatus[] }[] = [
  { roles: ["WORKER"], statuses: ["PRODUCTION", "STORAGE", "INSTALLATION", "DONE"] },
  { roles: ["MOUNTER"], statuses: ["PRODUCTION", "STORAGE", "INSTALLATION", "DONE"] },
  { roles: ["WORKER", "MOUNTER"], statuses: ["PRODUCTION", "STORAGE", "INSTALLATION", "DONE"] },
];

test("рабочий и монтажник видят характеристики своих этапов без назначения через карточку, список и проект", async () => {
  for (const { roles, statuses } of cases) {
    const result = await queries.listProducts(actorId, roles, { activeOnly: false });
    assert.deepEqual(new Set(result.rows.map(row => row.status)), new Set(statuses));
    assert.deepEqual(visibleProductStatuses(roles).map(row => row.id), statuses);
    const project = await projects.getProjectFor(actorId, roles, String(parent.id));
    assert.ok(project);
    assert.deepEqual(new Set(project.products.map(row => row.status)), new Set(statuses));
    assert.deepEqual(project.payments, []);
    for (const status of statuses) {
      const card = await queries.getProductFor(actorId, roles, status);
      assert.ok(card);
      assert.deepEqual(card.tasks, []);
      const assignedCard = await queries.getProductFor(assigneeId, roles, status);
      assert.equal(assignedCard?.description, description);
      for (const row of [card, result.rows.find(row => row.status === status), project.products.find(row => row.status === status)]) {
        assert.ok(row);
        assert.equal(row.description, description, `${roles.join("+")} / ${status}`);
        assert.equal(row.expectedPrice, null);
        assert.equal(row.initialPrice, null);
      }
    }
    assert.equal(await queries.getProductFor(actorId, roles, "DESIGN"), null);
  }
  const actor = { id: actorId, roles: ["WORKER"] as Role[] };
  assert.ok(await queries.getProductFor(actor.id, actor.roles, "INSTALLATION"));
  assert.ok(await queries.getProductFor(actor.id, ["MOUNTER"], "PRODUCTION"));
  const mounter = { id: actor.id, roles: ["MOUNTER"] as Role[] };
  assert.equal(matches(products.find(item => item.id === "PRODUCTION")!, operationalProductWhere(mounter)), false);
  assert.equal((await queries.listProducts(actor.id, actor.roles, { activeOnly: false, status: "DESIGN" })).total, 0);
  const list = await projects.listProjects(actor.id, actor.roles, { activeOnly: false });
  assert.equal(list.rows.find(row => row.id === parent.id)?._count.products, 4);
  assert.deepEqual(new Set((await queries.listProductOptions(String(parent.id), actor)).map(row => row.id)), new Set(["PRODUCTION", "STORAGE", "INSTALLATION", "DONE"]));
  assert.equal((await queries.listProducts(actor.id, actor.roles, { activeOnly: true, status: "DONE" })).total, 0);
  const row = products.find(item => item.id === "PRODUCTION")!;
  assert.equal(matches(row, productEditWhere(actor)), false);
  assert.equal(matches({ id: "foreign-task", assigneeId: "other", product: row }, taskExecutionWhere(actor)), false);
  assert.equal(await resolveUploadContext(db, actor, { projectId: String(parent.id), productId: "PRODUCTION", taskId: null }), null);
});

test("карточка готового изделия показывает работы, задачи и эскизы с отдельными правами на операции", async () => {
  const product = products.find(row => row.id === "DONE")!;
  const work = { id: "finished-work", title: "Сборка", product, project: parent,
    productId: product.id, projectId: parent.id, paymentKind: "LEGACY", priceSnapshot: 150, total: 300, tasks: [] };
  const task = { id: "finished-task", title: "Собрать корпус", assigneeId: assigneeId, product, project: parent, work,
    productId: product.id, projectId: parent.id, workId: work.id, status: "NEW", dependencies: [], files: [] };
  const file = { id: "finished-file", fileName: "Эскиз.png", product, project: parent, task,
    productId: product.id, projectId: parent.id, taskId: task.id, section: "PRODUCTION" };
  Object.assign(product, { works: [work], tasks: [task], files: [file], sketchFile: file });
  try {
    for (const role of ["WORKER", "MOUNTER", "ENGINEER"] as const) {
      const actor = { id: assigneeId, roles: [role] };
      const card = await queries.getProductFor(actor.id, actor.roles, String(product.id));
      assert.equal(card?.sketchFile?.id, file.id);
      assert.deepEqual(card?.files.map(row => row.id), [file.id]);
      assert.deepEqual(card?.tasks.map(row => row.title), [task.title]);
      assert.deepEqual(card?.works.map(row => [row.title, row.priceSnapshot, row.total]), [[work.title, null, null]]);
      assert.equal(matches(file, fileVisibilityWhere(actor)), true);
      assert.equal(matches(task, taskVisibilityWhere(actor)), false);
      assert.equal(matches(task, taskExecutionWhere(actor)), false);
      assert.equal(matches(product, productEditWhere(actor)), false);
      if (role !== "ENGINEER") {
        assert.equal(matches(product, operationalProductWhere(actor)), false);
        assert.equal(await resolveUploadContext(db, actor, { projectId: String(parent.id), productId: String(product.id), taskId: null }), null);
      }
    }
  } finally {
    Object.assign(product, { works: [], tasks: [], files: [], sketchFile: null });
  }
});

test("производственные роли не могут менять строку или прежнее описание, в том числе после назначения", async () => {
  const transaction: TaskTransaction = operation => operation(db);
  for (const { roles, statuses } of cases) {
    const productId = statuses[0];
    for (const id of [actorId, assigneeId]) {
      const actor = { id, roles, name: "Исполнитель", source: "web" as const };
      const sectionId = randomUUID();
      const structured = await mutations.patchProductCore(actor, {
        productId, clientMutationId: sectionId, field: "technicalSpecificationRow", sectionId,
        expectedSourceGeneration: 0, expectedLegacyDescription: description, expectedRow: null,
        row: { label: "Петли", value: "С доводчиком" },
      }, transaction);
      assert.equal(structured.kind, "forbidden");
      const legacy = await mutations.patchProductCore(actor, { productId, clientMutationId: randomUUID(),
        field: "description", expectedValue: description, value: "Фасад: ясень" }, transaction);
      assert.equal(legacy.kind, "forbidden");
      const form = await mutations.updateProductCore(actor, productId, { description: "Фасад: ясень" }, { description }, transaction);
      assert.deepEqual(form, { ok: false, error: "Изделие не найдено" });
    }
  }
});
