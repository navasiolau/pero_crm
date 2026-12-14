import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStage } from "@prisma/client";
import { archivedProjectStageSchema } from "../src/lib/archived-statuses";
import { STAGES, isActiveProjectStage } from "../src/lib/stages";
import { normalizeListQuery } from "../src/lib/list-state";

test("Просчёт остаётся только в истории и не ломает смешанные фильтры", () => {
  assert.deepEqual(Object.values(ProjectStage), ["LEAD", "CONTRACT", "IN_WORK", "DONE", "REFUSED"]);
  assert.deepEqual(STAGES.map(stage => stage.id), Object.values(ProjectStage));
  assert.equal(isActiveProjectStage("ESTIMATE"), false);
  assert.equal(archivedProjectStageSchema.parse("ESTIMATE"), "ESTIMATE");
  const stages = (value: string) => new URLSearchParams(normalizeListQuery("projects", "stage=" + value)).get("stage");
  assert.equal(stages("ESTIMATE"), null);
  assert.equal(stages('["ESTIMATE","DONE"]'), '["DONE"]');
});
