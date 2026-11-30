-- Align the durable research cost ledger with the Prisma schema.
--
-- The first cost migration created the table with a fail-open monetaryCovered
-- default, wider decimals, text status/model columns, millisecond timestamps,
-- and two indexes that did not match the declared model. This migration makes
-- a fresh database and an upgraded database identical.

ALTER TABLE "ResearchCostReservation"
  ALTER COLUMN "monetaryCovered" SET DEFAULT true;

ALTER TABLE "ProviderRateCard"
  ALTER COLUMN "organizationId" SET DEFAULT '__unset__';

DROP INDEX IF EXISTS "ResearchCostReservation_organizationId_createdAt_status_idx";
DROP INDEX IF EXISTS "ResearchCostReservation_runId_createdAt_idx";

CREATE INDEX "ResearchCostReservation_organizationId_status_createdAt_idx"
  ON "ResearchCostReservation"("organizationId", "status", "createdAt");

CREATE INDEX "ResearchCostReservation_runId_status_monetaryCovered_idx"
  ON "ResearchCostReservation"("runId", "status", "monetaryCovered");
