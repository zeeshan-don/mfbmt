-- Additive schema for unattended supplier-grouped sourcing.
-- Existing SupplierQuote / SupplierOffer rows are preserved.

-- Align a pre-existing truncated unique index name with Prisma's expected name.
ALTER INDEX IF EXISTS "ProcurementEmailMessage_organizationId_provider_direction_exter" RENAME TO "ProcurementEmailMessage_organizationId_provider_direction_e_key";

ALTER TABLE "SupplierQuote" ADD COLUMN IF NOT EXISTS "enquiryId" TEXT;
ALTER TABLE "SupplierQuote" ADD COLUMN IF NOT EXISTS "sourcingThreadId" TEXT;

ALTER TABLE "SupplierQuoteItem" ADD COLUMN IF NOT EXISTS "enquiryItemId" TEXT;
ALTER TABLE "SupplierQuoteItem" ADD COLUMN IF NOT EXISTS "lineNo" INTEGER;
CREATE INDEX IF NOT EXISTS "SupplierQuoteItem_enquiryItemId_idx" ON "SupplierQuoteItem"("enquiryItemId");

DROP INDEX IF EXISTS "SupplierOffer_quoteItemId_key";
ALTER TABLE "SupplierOffer" ADD COLUMN IF NOT EXISTS "sourcingOfferVersionId" TEXT;

CREATE TABLE IF NOT EXISTS "SourcingPolicy" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "outreachEnabled" BOOLEAN NOT NULL DEFAULT false,
  "followUpEnabled" BOOLEAN NOT NULL DEFAULT false,
  "negotiationEnabled" BOOLEAN NOT NULL DEFAULT false,
  "customerQuotingEnabled" BOOLEAN NOT NULL DEFAULT false,
  "purchasingEnabled" BOOLEAN NOT NULL DEFAULT false,
  "resaleMode" BOOLEAN NOT NULL DEFAULT false,
  "maxItemsPerEnquiry" INTEGER NOT NULL DEFAULT 10,
  "maxNegotiationRounds" INTEGER NOT NULL DEFAULT 1,
  "maxOrderValueAed" DECIMAL(18,4),
  "maxEnquiryExposureAed" DECIMAL(18,4),
  "maxOrdersPerSupplier" INTEGER NOT NULL DEFAULT 5,
  "allowSplitFulfilment" BOOLEAN NOT NULL DEFAULT true,
  "allowSurplusPurchases" BOOLEAN NOT NULL DEFAULT false,
  "planningDeadlineHours" INTEGER NOT NULL DEFAULT 24,
  "quoteValidityDays" INTEGER NOT NULL DEFAULT 14,
  "markupPct" DOUBLE PRECISION NOT NULL DEFAULT 15,
  "marginFloorPct" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "escalationJson" TEXT NOT NULL DEFAULT '{}',
  "pausedAt" TIMESTAMP(3),
  "pausedBy" TEXT,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SourcingPolicy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingPolicy_organizationId_key" ON "SourcingPolicy"("organizationId");

CREATE TABLE IF NOT EXISTS "SourcingOutreachPlan" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'COLLECTING',
  "policyVersion" INTEGER NOT NULL DEFAULT 1,
  "freezeAt" TIMESTAMP(3),
  "frozenAt" TIMESTAMP(3),
  "lineCount" INTEGER NOT NULL DEFAULT 0,
  "supplierCount" INTEGER NOT NULL DEFAULT 0,
  "planJson" TEXT NOT NULL DEFAULT '{}',
  "hash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SourcingOutreachPlan_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingOutreachPlan_enquiryId_version_key" ON "SourcingOutreachPlan"("enquiryId", "version");
CREATE INDEX IF NOT EXISTS "SourcingOutreachPlan_organizationId_enquiryId_status_idx" ON "SourcingOutreachPlan"("organizationId", "enquiryId", "status");

CREATE TABLE IF NOT EXISTS "SourcingDiscoveryLine" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "resultJson" TEXT NOT NULL DEFAULT '{}',
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SourcingDiscoveryLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingDiscoveryLine_enquiryId_enquiryItemId_key" ON "SourcingDiscoveryLine"("enquiryId", "enquiryItemId");
CREATE INDEX IF NOT EXISTS "SourcingDiscoveryLine_organizationId_enquiryId_status_idx" ON "SourcingDiscoveryLine"("organizationId", "enquiryId", "status");

CREATE TABLE IF NOT EXISTS "SourcingCandidateEvidence" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "supplierId" TEXT,
  "supplierName" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "qualified" BOOLEAN NOT NULL DEFAULT false,
  "reason" TEXT,
  "score" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "evidenceJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingCandidateEvidence_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SourcingCandidateEvidence_organizationId_enquiryId_enquiryI_idx" ON "SourcingCandidateEvidence"("organizationId", "enquiryId", "enquiryItemId");
CREATE INDEX IF NOT EXISTS "SourcingCandidateEvidence_organizationId_supplierId_idx" ON "SourcingCandidateEvidence"("organizationId", "supplierId");

CREATE TABLE IF NOT EXISTS "SupplierThread" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "supplierId" TEXT NOT NULL,
  "supplierEmail" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "token" TEXT NOT NULL,
  "correlationToken" TEXT NOT NULL,
  "subject" TEXT,
  "providerThreadId" TEXT,
  "providerMessageId" TEXT,
  "round" INTEGER NOT NULL DEFAULT 0,
  "firstSentAt" TIMESTAMP(3),
  "lastInboundAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SupplierThread_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierThread_token_key" ON "SupplierThread"("token");
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierThread_correlationToken_key" ON "SupplierThread"("correlationToken");
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierThread_organizationId_enquiryId_supplierId_key" ON "SupplierThread"("organizationId", "enquiryId", "supplierId");
CREATE INDEX IF NOT EXISTS "SupplierThread_organizationId_providerThreadId_idx" ON "SupplierThread"("organizationId", "providerThreadId");
CREATE INDEX IF NOT EXISTS "SupplierThread_organizationId_supplierEmail_idx" ON "SupplierThread"("organizationId", "supplierEmail");

CREATE TABLE IF NOT EXISTS "SupplierThreadLine" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "threadId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "requestedQty" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SupplierThreadLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierThreadLine_threadId_enquiryItemId_key" ON "SupplierThreadLine"("threadId", "enquiryItemId");
CREATE INDEX IF NOT EXISTS "SupplierThreadLine_organizationId_enquiryItemId_idx" ON "SupplierThreadLine"("organizationId", "enquiryItemId");

CREATE TABLE IF NOT EXISTS "SourcingMessage" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "threadId" TEXT,
  "kind" TEXT NOT NULL,
  "round" INTEGER NOT NULL DEFAULT 0,
  "operationKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "recipient" TEXT NOT NULL,
  "subject" TEXT,
  "body" TEXT NOT NULL DEFAULT '',
  "attachmentsJson" TEXT NOT NULL DEFAULT '[]',
  "outboundMessageId" TEXT,
  "providerMessageId" TEXT,
  "providerThreadId" TEXT,
  "error" TEXT,
  "policyVersion" INTEGER,
  "decisionJson" TEXT NOT NULL DEFAULT '{}',
  "sentAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SourcingMessage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingMessage_organizationId_operationKey_key" ON "SourcingMessage"("organizationId", "operationKey");
CREATE INDEX IF NOT EXISTS "SourcingMessage_organizationId_enquiryId_kind_idx" ON "SourcingMessage"("organizationId", "enquiryId", "kind");
CREATE INDEX IF NOT EXISTS "SourcingMessage_threadId_idx" ON "SourcingMessage"("threadId");

CREATE TABLE IF NOT EXISTS "SourcingOfferVersion" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  "supplierId" TEXT NOT NULL,
  "supplierName" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'VALID',
  "responseStatus" TEXT NOT NULL DEFAULT 'QUOTED',
  "unitPrice" DECIMAL(18,4),
  "currency" TEXT,
  "priceBasis" TEXT NOT NULL DEFAULT 'DELIVERED',
  "quantityAvailable" DOUBLE PRECISION,
  "moq" DOUBLE PRECISION,
  "packSize" DOUBLE PRECISION,
  "leadTimeDays" INTEGER,
  "expressLeadTimeDays" INTEGER,
  "expressSurchargePerShipment" DECIMAL(18,4),
  "freightPerShipment" DECIMAL(18,4),
  "validityDate" TIMESTAMP(3),
  "paymentTerms" TEXT,
  "offeredDescription" TEXT,
  "offeredMaterial" TEXT,
  "offeredGrade" TEXT,
  "offeredSize" TEXT,
  "offeredStandard" TEXT,
  "matchStatus" TEXT NOT NULL DEFAULT 'UNKNOWN',
  "eligible" BOOLEAN NOT NULL DEFAULT false,
  "exclusionReason" TEXT,
  "sourceReplyId" TEXT,
  "supplierQuoteId" TEXT,
  "supplierQuoteItemId" TEXT,
  "supplierOfferId" TEXT,
  "evidenceJson" TEXT NOT NULL DEFAULT '{}',
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingOfferVersion_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingOfferVersion_threadId_enquiryItemId_version_key" ON "SourcingOfferVersion"("threadId", "enquiryItemId", "version");
CREATE INDEX IF NOT EXISTS "SourcingOfferVersion_organizationId_enquiryId_enquiryItemId_idx" ON "SourcingOfferVersion"("organizationId", "enquiryId", "enquiryItemId", "status");
CREATE INDEX IF NOT EXISTS "SourcingOfferVersion_organizationId_supplierId_idx" ON "SourcingOfferVersion"("organizationId", "supplierId");

CREATE TABLE IF NOT EXISTS "SourcingAllocationPlan" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CANDIDATE',
  "policyVersion" INTEGER NOT NULL DEFAULT 1,
  "currency" TEXT NOT NULL DEFAULT 'AED',
  "requiredDate" TIMESTAMP(3),
  "standardTotal" DECIMAL(18,4),
  "fasterDeadline" TIMESTAMP(3),
  "fasterTotal" DECIMAL(18,4),
  "firstComparableTotal" DECIMAL(18,4),
  "baselineTotal" DECIMAL(18,4),
  "quotedReduction" DECIMAL(18,4) NOT NULL DEFAULT 0,
  "realizedSavings" DECIMAL(18,4) NOT NULL DEFAULT 0,
  "coverageJson" TEXT NOT NULL DEFAULT '{}',
  "exclusionsJson" TEXT NOT NULL DEFAULT '[]',
  "linesJson" TEXT NOT NULL DEFAULT '[]',
  "suppliersJson" TEXT NOT NULL DEFAULT '[]',
  "solverJson" TEXT NOT NULL DEFAULT '{}',
  "inputHash" TEXT NOT NULL,
  "supersedesId" TEXT,
  "invalidatedAt" TIMESTAMP(3),
  "invalidatedReason" TEXT,
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingAllocationPlan_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingAllocationPlan_enquiryId_version_key" ON "SourcingAllocationPlan"("enquiryId", "version");
CREATE INDEX IF NOT EXISTS "SourcingAllocationPlan_organizationId_enquiryId_status_idx" ON "SourcingAllocationPlan"("organizationId", "enquiryId", "status");

CREATE TABLE IF NOT EXISTS "SourcingAllocationLine" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "planId" TEXT NOT NULL,
  "enquiryItemId" TEXT NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "requestedQty" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL,
  "stockQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "purchaseQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "supplierId" TEXT,
  "supplierName" TEXT,
  "offerVersionId" TEXT,
  "unitPrice" DECIMAL(18,4),
  "lineTotal" DECIMAL(18,4),
  "leadTimeDays" INTEGER,
  "deliveryDate" TIMESTAMP(3),
  "option" TEXT NOT NULL DEFAULT 'STANDARD',
  "status" TEXT NOT NULL,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingAllocationLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingAllocationLine_planId_enquiryItemId_key" ON "SourcingAllocationLine"("planId", "enquiryItemId");
CREATE INDEX IF NOT EXISTS "SourcingAllocationLine_organizationId_planId_idx" ON "SourcingAllocationLine"("organizationId", "planId");

CREATE TABLE IF NOT EXISTS "SourcingBaseline" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'FIRST_COMPARABLE',
  "total" DECIMAL(18,4) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'AED',
  "evidenceJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingBaseline_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SourcingBaseline_organizationId_enquiryId_kind_idx" ON "SourcingBaseline"("organizationId", "enquiryId", "kind");

CREATE TABLE IF NOT EXISTS "SourcingDigest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "recipient" TEXT NOT NULL,
  "localDate" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "payloadJson" TEXT NOT NULL DEFAULT '{}',
  "outboundMessageId" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingDigest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SourcingDigest_organizationId_recipient_localDate_key" ON "SourcingDigest"("organizationId", "recipient", "localDate");
CREATE INDEX IF NOT EXISTS "SourcingDigest_organizationId_localDate_idx" ON "SourcingDigest"("organizationId", "localDate");

CREATE TABLE IF NOT EXISTS "SourcingEvent" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "enquiryId" TEXT,
  "threadId" TEXT,
  "type" TEXT NOT NULL,
  "payloadJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SourcingEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SourcingEvent_organizationId_enquiryId_createdAt_idx" ON "SourcingEvent"("organizationId", "enquiryId", "createdAt");

ALTER TABLE "SourcingPolicy" ADD CONSTRAINT "SourcingPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingOutreachPlan" ADD CONSTRAINT "SourcingOutreachPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingDiscoveryLine" ADD CONSTRAINT "SourcingDiscoveryLine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingCandidateEvidence" ADD CONSTRAINT "SourcingCandidateEvidence_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierThread" ADD CONSTRAINT "SupplierThread_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierThreadLine" ADD CONSTRAINT "SupplierThreadLine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierThreadLine" ADD CONSTRAINT "SupplierThreadLine_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "SupplierThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingMessage" ADD CONSTRAINT "SourcingMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingOfferVersion" ADD CONSTRAINT "SourcingOfferVersion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingAllocationPlan" ADD CONSTRAINT "SourcingAllocationPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingAllocationLine" ADD CONSTRAINT "SourcingAllocationLine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingAllocationLine" ADD CONSTRAINT "SourcingAllocationLine_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SourcingAllocationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingBaseline" ADD CONSTRAINT "SourcingBaseline_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingDigest" ADD CONSTRAINT "SourcingDigest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourcingEvent" ADD CONSTRAINT "SourcingEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
