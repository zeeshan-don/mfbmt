-- Business learning engine: an append-only event log plus versioned knowledge
-- records. Written idempotently so a partially-applied environment converges.

CREATE TABLE IF NOT EXISTS "LearningEvent" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "type" TEXT NOT NULL,
  "dedupeKey" TEXT NOT NULL,
  "enquiryId" TEXT,
  "enquiryItemId" TEXT,
  "supplierId" TEXT,
  "actorLabel" TEXT NOT NULL DEFAULT 'system',
  "payloadJson" TEXT NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'RECORDED',
  "processedAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LearningEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "LearningEvent_organizationId_dedupeKey_key"
  ON "LearningEvent" ("organizationId", "dedupeKey");
CREATE INDEX IF NOT EXISTS "LearningEvent_organizationId_createdAt_idx"
  ON "LearningEvent" ("organizationId", "createdAt");
CREATE INDEX IF NOT EXISTS "LearningEvent_organizationId_status_idx"
  ON "LearningEvent" ("organizationId", "status");
CREATE INDEX IF NOT EXISTS "LearningEvent_enquiryId_idx" ON "LearningEvent" ("enquiryId");
CREATE INDEX IF NOT EXISTS "LearningEvent_enquiryItemId_idx" ON "LearningEvent" ("enquiryItemId");
CREATE INDEX IF NOT EXISTS "LearningEvent_supplierId_idx" ON "LearningEvent" ("supplierId");


CREATE TABLE IF NOT EXISTS "KnowledgeRecord" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'INFERRED',
  "scope" TEXT NOT NULL DEFAULT 'TENANT',
  "scopeRef" TEXT,
  "subjectKey" TEXT NOT NULL,
  "attribute" TEXT,
  "valueJson" TEXT NOT NULL DEFAULT '{}',
  "originalValueJson" TEXT,
  "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "evidenceJson" TEXT NOT NULL DEFAULT '[]',
  "sourceEventId" TEXT,
  "sourceEnquiryId" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "supersededById" TEXT,
  "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "lastVerifiedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "createdByLabel" TEXT NOT NULL DEFAULT 'system',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "KnowledgeRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "KnowledgeRecord_supersededById_key"
  ON "KnowledgeRecord" ("supersededById");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_organizationId_kind_subjectKey_idx"
  ON "KnowledgeRecord" ("organizationId", "kind", "subjectKey");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_organizationId_status_idx"
  ON "KnowledgeRecord" ("organizationId", "status");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_organizationId_scope_scopeRef_idx"
  ON "KnowledgeRecord" ("organizationId", "scope", "scopeRef");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_sourceEventId_idx" ON "KnowledgeRecord" ("sourceEventId");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_sourceEnquiryId_idx" ON "KnowledgeRecord" ("sourceEnquiryId");
CREATE INDEX IF NOT EXISTS "KnowledgeRecord_organizationId_createdAt_idx"
  ON "KnowledgeRecord" ("organizationId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'LearningEvent_organizationId_fkey'
  ) THEN
    ALTER TABLE "LearningEvent"
      ADD CONSTRAINT "LearningEvent_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'KnowledgeRecord_organizationId_fkey'
  ) THEN
    ALTER TABLE "KnowledgeRecord"
      ADD CONSTRAINT "KnowledgeRecord_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'KnowledgeRecord_supersededById_fkey'
  ) THEN
    ALTER TABLE "KnowledgeRecord"
      ADD CONSTRAINT "KnowledgeRecord_supersededById_fkey"
      FOREIGN KEY ("supersededById") REFERENCES "KnowledgeRecord"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
