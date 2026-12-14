-- Возврат в Лид не выпускает документы и не запускает переходы изделий.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '120s';
SELECT pg_advisory_xact_lock(18435, 55001);
LOCK TABLE "Project", "ProjectStageHistory", "CommercialProposal", "ProposalJob", "ChangeLog"
  IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE "_retired_projects_284" ON COMMIT DROP AS
SELECT id, stage::text AS "fromStage", 'LEAD'::text AS "toStage"
FROM "Project" WHERE stage = 'ESTIMATE';

CREATE TEMP TABLE "_retired_proposals_284" ON COMMIT DROP AS
SELECT cp.id, cp."acceptedVersionId", cp."retentionEpoch"
FROM "CommercialProposal" cp JOIN "_retired_projects_284" p ON p.id = cp."projectId"
WHERE p."toStage" = 'LEAD';

UPDATE "ProposalJob" SET state = 'CANCELLED', "leaseOwner" = NULL, "leaseUntil" = NULL,
  "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
WHERE "proposalId" IN (SELECT id FROM "_retired_proposals_284")
  AND kind = 'PRUNE_VERSIONS' AND state IN ('PENDING', 'PROCESSING', 'FAILED');
UPDATE "CommercialProposal" cp SET "acceptedVersionId" = NULL, "acceptedAt" = NULL,
  "retentionEpoch" = old."retentionEpoch" + 1, "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "_retired_proposals_284" old WHERE cp.id = old.id;
INSERT INTO "ChangeLog" (id, "actorType", "actorId", "actorName", entity, "entityId", action, field, "oldValue", "newValue", source, "createdAt")
SELECT 'migration284:acceptance:' || id, 'system', 'system', 'Миграция рабочих статусов №284',
  'commercialProposal', id, 'acceptance.retire', 'acceptedVersionId',
  jsonb_build_object('acceptedVersionId', "acceptedVersionId", 'retentionEpoch', "retentionEpoch"),
  jsonb_build_object('acceptedVersionId', NULL, 'retentionEpoch', "retentionEpoch" + 1, 'migration', '284'),
  'migration', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "_retired_proposals_284";

UPDATE "Project" p SET stage = old."toStage"::"ProjectStage", "stageChangedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "_retired_projects_284" old WHERE p.id = old.id;
INSERT INTO "ProjectStageHistory" (id, "projectId", "fromStage", "toStage", comment, "createdAt")
SELECT 'migration284:project:' || id, id, "fromStage", "toStage",
  'Служебный перенос статусов №284, без начислений и выпуска документов', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "_retired_projects_284";
INSERT INTO "ChangeLog" (id, "actorType", "actorId", "actorName", entity, "entityId", action, field, "oldValue", "newValue", source, "createdAt")
SELECT 'migration284:project:' || id, 'system', 'system', 'Миграция рабочих статусов №284',
  'project', id, 'stage.retire', 'stage', to_jsonb("fromStage"),
  jsonb_build_object('stage', "toStage", 'migration', '284'), 'migration', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "_retired_projects_284";

DROP TRIGGER "Project_track_workflow_revision" ON "Project";
ALTER TABLE "Project" ALTER COLUMN stage DROP DEFAULT;
ALTER TYPE "ProjectStage" RENAME TO "ProjectStage_retired_284";
CREATE TYPE "ProjectStage" AS ENUM ('LEAD', 'CONTRACT', 'IN_WORK', 'DONE', 'REFUSED');
ALTER TABLE "Project" ALTER COLUMN stage TYPE "ProjectStage" USING stage::text::"ProjectStage";
ALTER TABLE "Project" ALTER COLUMN stage SET DEFAULT 'LEAD'::"ProjectStage";
DROP TYPE "ProjectStage_retired_284";

CREATE TRIGGER "Project_track_workflow_revision"
BEFORE UPDATE OF stage, "stageChangedAt", "workflowRevision", "refusalReason", "refusalComment" ON "Project"
FOR EACH ROW EXECUTE FUNCTION "pero_track_workflow_revision"('stage', 'stageChangedAt', 'refusalReason', 'refusalComment');
COMMIT;
