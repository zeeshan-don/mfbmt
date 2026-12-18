-- Additive release: company-wide sourcing rounds, consolidated demand,
-- supplier batches, price memory, supervision and approval binding.
-- All statements are additive and safe for existing rows.

ALTER TABLE "SourcingPolicy"
  ADD COLUMN IF NOT EXISTS "sourcingMode" TEXT NOT NULL DEFAULT 'LEGACY_ENQUIRY',
  ADD COLUMN IF NOT EXISTS "commercialWorkflow" TEXT NOT NULL DEFAULT 'LEGACY_STANDING',
  ADD COLUMN IF NOT EXISTS "businessTimezone" TEXT NOT NULL DEFAULT 'Asia/Dubai',
  ADD COLUMN IF NOT EXISTS "roundTimesJson" TEXT NOT NULL DEFAULT '["10:00","13:00","16:00","18:00"]',
  ADD COLUMN IF NOT EXISTS "businessDaysJson" TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
  ADD COLUMN IF NOT EXISTS "holidaysJson" TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS "maxWaitHours" INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN IF NOT EXISTS "maxLinesPerRound" INTEGER NOT NULL DEFAULT 2000,
  ADD COLUMN IF NOT EXISTS "batchAttachmentThreshold" INTEGER NOT NULL DEFAULT 25;

ALTER TABLE "Approval"
  ADD COLUMN IF NOT EXISTS "contentHash" TEXT,
  ADD COLUMN IF NOT EXISTS "boundRecipient" TEXT,
  ADD COLUMN IF NOT EXISTS "boundSender" TEXT,
  ADD COLUMN IF NOT EXISTS "documentVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "category" TEXT,
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "invalidatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "invalidatedReason" TEXT;

ALTER TABLE "SourcingMessage"
  ADD COLUMN IF NOT EXISTS "attachmentStorageJson" TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS "batchId" TEXT;

ALTER TABLE "SourcingOfferVersion"
  ADD COLUMN IF NOT EXISTS "batchId" TEXT,
  ADD COLUMN IF NOT EXISTS "batchLineId" TEXT,
  ADD COLUMN IF NOT EXISTS "negotiationRound" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "offeredCertificates" TEXT,
  ADD COLUMN IF NOT EXISTS "offeredWarranty" TEXT;

ALTER TABLE "PurchaseOrder"
  ADD COLUMN IF NOT EXISTS "pdfPath" TEXT;

ALTER TABLE "CustomerInvoice"
  ADD COLUMN IF NOT EXISTS "pdfPath" TEXT,
  ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "sentTo" TEXT,
  ADD COLUMN IF NOT EXISTS "providerMessageId" TEXT;

CREATE TABLE IF NOT EXISTS "SourcingRound" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "roundKey" TEXT NOT NULL,
  "scheduledFor" TIMESTAMP(3) NOT NULL,
  "cutoffAt" TIMESTAMP(3) NOT NULL,
  "timezone" TEXT NOT NULL DEFAULT 'Asia/Dubai',
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "recovered" BOOLEAN NOT NULL DEFAULT false,
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "statsJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingRound_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SourcingDemand" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "canonicalKey" TEXT NOT NULL,
  "normalizedSpecJson" TEXT NOT NULL DEFAULT '{}',
  "description" TEXT NOT NULL,
  "quantity" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL DEFAULT 'pcs',
  "deliveryLocation" TEXT,
  "deadlineAt" TIMESTAMP(3),
  "urgency" TEXT NOT NULL DEFAULT 'NORMAL',
  "stockQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "reservedQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "toSource" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'ESTIMATED',
  "roundId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingDemand_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SourcingBatch" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "roundId" TEXT,
  "supplierId" TEXT NOT NULL,
  "supplierName" TEXT NOT NULL,
  "supplierEmail" TEXT NOT NULL,
  "correlationToken" TEXT NOT NULL,
  "threadId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "operationKey" TEXT NOT NULL,
  "lineCount" INTEGER NOT NULL DEFAULT 0,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SourcingBatchLine" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "batchId" TEXT NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "lineRef" TEXT NOT NULL,
  "canonicalKey" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "specsJson" TEXT NOT NULL DEFAULT '{}',
  "quantity" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL DEFAULT 'pcs',
  "requestedTiersJson" TEXT NOT NULL DEFAULT '[]',
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingBatchLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SourcingBatchLineAllocation" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "batchLineId" TEXT NOT NULL,
  "demandId" TEXT NOT NULL,
  "enquiryId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "quantity" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL DEFAULT 'pcs',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingBatchLineAllocation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SupplierPriceHistory" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "canonicalKey" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "specsJson" TEXT NOT NULL DEFAULT '{}',
  "supplierId" TEXT,
  "supplierName" TEXT NOT NULL,
  "contactEmail" TEXT,
  "sourceOfferVersionId" TEXT,
  "batchId" TEXT,
  "batchLineId" TEXT,
  "enquiryId" TEXT,
  "enquiryItemId" TEXT,
  "originalPrice" DECIMAL(18,4),
  "revisedPrice" DECIMAL(18,4),
  "finalQuotedPrice" DECIMAL(18,4),
  "approvedPurchasePrice" DECIMAL(18,4),
  "actualPurchasedPrice" DECIMAL(18,4),
  "quantity" DOUBLE PRECISION,
  "priceTierQty" DOUBLE PRECISION,
  "moq" DOUBLE PRECISION,
  "currency" TEXT,
  "fxEvidenceJson" TEXT NOT NULL DEFAULT '{}',
  "freightPerShipment" DECIMAL(18,4),
  "landedCost" DECIMAL(18,4),
  "taxTreatment" TEXT,
  "quotedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "promisedDeliveryDate" TIMESTAMP(3),
  "actualDeliveryDate" TIMESTAMP(3),
  "qualityStatus" TEXT NOT NULL DEFAULT 'PENDING',
  "returnsCount" INTEGER NOT NULL DEFAULT 0,
  "discrepancyNote" TEXT,
  "evidenceJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupplierPriceHistory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SupervisorCheck" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "subjectType" TEXT NOT NULL,
  "subjectId" TEXT NOT NULL,
  "checkType" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "inputsJson" TEXT NOT NULL DEFAULT '{}',
  "outputJson" TEXT NOT NULL DEFAULT '{}',
  "evidenceJson" TEXT NOT NULL DEFAULT '{}',
  "decision" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupervisorCheck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SourcingRound_organizationId_roundKey_key" ON "SourcingRound"("organizationId", "roundKey");
CREATE INDEX IF NOT EXISTS "SourcingRound_organizationId_status_scheduledFor_idx" ON "SourcingRound"("organizationId", "status", "scheduledFor");

CREATE UNIQUE INDEX IF NOT EXISTS "SourcingDemand_organizationId_enquiryItemId_key" ON "SourcingDemand"("organizationId", "enquiryItemId");
CREATE INDEX IF NOT EXISTS "SourcingDemand_organizationId_canonicalKey_status_idx" ON "SourcingDemand"("organizationId", "canonicalKey", "status");
CREATE INDEX IF NOT EXISTS "SourcingDemand_organizationId_enquiryId_idx" ON "SourcingDemand"("organizationId", "enquiryId");
CREATE INDEX IF NOT EXISTS "SourcingDemand_roundId_idx" ON "SourcingDemand"("roundId");

CREATE UNIQUE INDEX IF NOT EXISTS "SourcingBatch_correlationToken_key" ON "SourcingBatch"("correlationToken");
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingBatch_organizationId_operationKey_key" ON "SourcingBatch"("organizationId", "operationKey");
CREATE INDEX IF NOT EXISTS "SourcingBatch_organizationId_supplierId_status_idx" ON "SourcingBatch"("organizationId", "supplierId", "status");
CREATE INDEX IF NOT EXISTS "SourcingBatch_organizationId_roundId_idx" ON "SourcingBatch"("organizationId", "roundId");

CREATE UNIQUE INDEX IF NOT EXISTS "SourcingBatchLine_batchId_lineNo_key" ON "SourcingBatchLine"("batchId", "lineNo");
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingBatchLine_batchId_lineRef_key" ON "SourcingBatchLine"("batchId", "lineRef");
CREATE INDEX IF NOT EXISTS "SourcingBatchLine_organizationId_canonicalKey_idx" ON "SourcingBatchLine"("organizationId", "canonicalKey");

CREATE UNIQUE INDEX IF NOT EXISTS "SourcingBatchLineAllocation_batchLineId_demandId_key" ON "SourcingBatchLineAllocation"("batchLineId", "demandId");
CREATE INDEX IF NOT EXISTS "SourcingBatchLineAllocation_organizationId_demandId_idx" ON "SourcingBatchLineAllocation"("organizationId", "demandId");
CREATE INDEX IF NOT EXISTS "SourcingBatchLineAllocation_organizationId_enquiryId_idx" ON "SourcingBatchLineAllocation"("organizationId", "enquiryId");

CREATE INDEX IF NOT EXISTS "SupplierPriceHistory_organizationId_canonicalKey_quotedAt_idx" ON "SupplierPriceHistory"("organizationId", "canonicalKey", "quotedAt");
CREATE INDEX IF NOT EXISTS "SupplierPriceHistory_organizationId_supplierId_quotedAt_idx" ON "SupplierPriceHistory"("organizationId", "supplierId", "quotedAt");

CREATE INDEX IF NOT EXISTS "SupervisorCheck_organizationId_subjectType_subjectId_create_idx" ON "SupervisorCheck"("organizationId", "subjectType", "subjectId", "createdAt");
CREATE INDEX IF NOT EXISTS "SupervisorCheck_organizationId_checkType_status_createdAt_idx" ON "SupervisorCheck"("organizationId", "checkType", "status", "createdAt");

CREATE INDEX IF NOT EXISTS "SourcingMessage_organizationId_batchId_idx" ON "SourcingMessage"("organizationId", "batchId");

ALTER TABLE "SourcingRound" ADD CONSTRAINT "SourcingRound_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingDemand" ADD CONSTRAINT "SourcingDemand_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingDemand" ADD CONSTRAINT "SourcingDemand_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "SourcingRound"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SourcingBatch" ADD CONSTRAINT "SourcingBatch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBatch" ADD CONSTRAINT "SourcingBatch_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "SourcingRound"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SourcingBatchLine" ADD CONSTRAINT "SourcingBatchLine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBatchLine" ADD CONSTRAINT "SourcingBatchLine_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SourcingBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBatchLineAllocation" ADD CONSTRAINT "SourcingBatchLineAllocation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBatchLineAllocation" ADD CONSTRAINT "SourcingBatchLineAllocation_batchLineId_fkey" FOREIGN KEY ("batchLineId") REFERENCES "SourcingBatchLine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBatchLineAllocation" ADD CONSTRAINT "SourcingBatchLineAllocation_demandId_fkey" FOREIGN KEY ("demandId") REFERENCES "SourcingDemand"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierPriceHistory" ADD CONSTRAINT "SupplierPriceHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupervisorCheck" ADD CONSTRAINT "SupervisorCheck_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
