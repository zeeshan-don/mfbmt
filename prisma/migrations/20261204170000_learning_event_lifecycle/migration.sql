-- Learning event lifecycle hardening.
--
-- status gains SKIPPED (valid, no learning rule) and QUARANTINED (permanent
-- failure). lockedUntil is the consumer lease so two workers cannot process the
-- same event and a crashed worker's lease can be reclaimed. statusReason explains
-- a skip/quarantine without overloading lastError.
--
-- Additive and idempotent.

ALTER TABLE "LearningEvent" ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMP(3);
ALTER TABLE "LearningEvent" ADD COLUMN IF NOT EXISTS "statusReason" TEXT;

CREATE INDEX IF NOT EXISTS "LearningEvent_organizationId_status_lockedUntil_idx"
  ON "LearningEvent" ("organizationId", "status", "lockedUntil");
