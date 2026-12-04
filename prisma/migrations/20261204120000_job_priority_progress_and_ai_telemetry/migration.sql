-- Job priority: interactive work outranks bulk processing, and the claim query
-- needs an index that matches its new ordering.
ALTER TABLE "BackgroundJob" ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "BackgroundJob_status_priority_runAfter_idx"
  ON "BackgroundJob" ("status", "priority", "runAfter");

-- Durable progress events. Ordered by a monotonic id so an SSE client can resume
-- from Last-Event-ID without gaps or duplicates.
CREATE TABLE IF NOT EXISTS "JobProgressEvent" (
  "id" BIGSERIAL NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "jobId" TEXT,
  "enquiryId" TEXT,
  "state" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "detailJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobProgressEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "JobProgressEvent_organizationId_id_idx"
  ON "JobProgressEvent" ("organizationId", "id");
CREATE INDEX IF NOT EXISTS "JobProgressEvent_enquiryId_id_idx"
  ON "JobProgressEvent" ("enquiryId", "id");
CREATE INDEX IF NOT EXISTS "JobProgressEvent_jobId_idx" ON "JobProgressEvent" ("jobId");
CREATE INDEX IF NOT EXISTS "JobProgressEvent_createdAt_idx" ON "JobProgressEvent" ("createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'JobProgressEvent_organizationId_fkey'
  ) THEN
    ALTER TABLE "JobProgressEvent"
      ADD CONSTRAINT "JobProgressEvent_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AI gateway telemetry on the existing usage ledger.
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "capability" TEXT;
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "latencyMs" INTEGER;
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "retryCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "fallbackReason" TEXT;
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "traceId" TEXT;
CREATE INDEX IF NOT EXISTS "AiUsage_traceId_idx" ON "AiUsage" ("traceId");
