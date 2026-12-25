-- Add idempotent billable enquiry metering, cached token tracking, and indexed per-enquiry cost rollups
ALTER TABLE "AiUsage" ADD COLUMN IF NOT EXISTS "cachedInputTokens" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "AiUsage_organizationId_enquiryId_idx" ON "AiUsage"("organizationId", "enquiryId");
CREATE INDEX IF NOT EXISTS "AiUsage_enquiryId_idx" ON "AiUsage"("enquiryId");

ALTER TABLE "ResearchCostReservation" ADD COLUMN IF NOT EXISTS "enquiryId" TEXT;
CREATE INDEX IF NOT EXISTS "ResearchCostReservation_organizationId_enquiryId_idx" ON "ResearchCostReservation"("organizationId", "enquiryId");
CREATE INDEX IF NOT EXISTS "ResearchCostReservation_enquiryId_idx" ON "ResearchCostReservation"("enquiryId");

CREATE TABLE IF NOT EXISTS "BillableEnquiryUsage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "enquiryId" TEXT NOT NULL,
    "publicRef" TEXT NOT NULL,
    "sourceMessageId" TEXT,
    "channel" TEXT NOT NULL,
    "demandKind" TEXT NOT NULL DEFAULT 'DEMAND',
    "billedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillableEnquiryUsage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BillableEnquiryUsage_enquiryId_key" ON "BillableEnquiryUsage"("enquiryId");
CREATE UNIQUE INDEX IF NOT EXISTS "BillableEnquiryUsage_organizationId_enquiryId_key" ON "BillableEnquiryUsage"("organizationId", "enquiryId");
CREATE INDEX IF NOT EXISTS "BillableEnquiryUsage_organizationId_billedAt_idx" ON "BillableEnquiryUsage"("organizationId", "billedAt");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BillableEnquiryUsage_organizationId_fkey') THEN
        ALTER TABLE "BillableEnquiryUsage" ADD CONSTRAINT "BillableEnquiryUsage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BillableEnquiryUsage_enquiryId_fkey') THEN
        ALTER TABLE "BillableEnquiryUsage" ADD CONSTRAINT "BillableEnquiryUsage_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "Enquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
