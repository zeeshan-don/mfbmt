-- Keep a fresh database aligned with the ResearchRun schema declared for the
-- policy snapshot and final provider metadata. Both are written by the
-- research verification path; the nullable reservedAt placeholder is retained
-- for forward compatibility and is not yet read by application code.
ALTER TABLE "ResearchRun"
  ADD COLUMN "policySnapshotJson" TEXT NOT NULL DEFAULT '{}',
  ADD COLUMN "finalProviderMetaJson" TEXT NOT NULL DEFAULT '{}',
  ADD COLUMN "reservedAt" TIMESTAMP(3);
