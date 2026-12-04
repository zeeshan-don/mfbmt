-- Durable learning outbox fields.
--
-- sourceEventId records the business row an event was derived from (audit entry,
-- approval, delivery), so events are traceable back to their cause.
-- attempts counts processing failures: a failed event is retried with backoff by
-- the drain job up to a cap, instead of looping forever or disappearing.
--
-- Additive and idempotent: safe on a database that already has the learning
-- engine tables, and safe to re-run.

ALTER TABLE "LearningEvent" ADD COLUMN IF NOT EXISTS "sourceEventId" TEXT;
ALTER TABLE "LearningEvent" ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "LearningEvent_sourceEventId_idx" ON "LearningEvent" ("sourceEventId");

-- The claim query filters on (status, attempts); replace the narrower index.
DROP INDEX IF EXISTS "LearningEvent_organizationId_status_idx";
CREATE INDEX IF NOT EXISTS "LearningEvent_organizationId_status_attempts_idx"
  ON "LearningEvent" ("organizationId", "status", "attempts");
