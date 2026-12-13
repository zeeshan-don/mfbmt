-- Durable capture for buyer outbound and supplier inbound purchase email.
CREATE TABLE "ProcurementEmailMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "provider" TEXT NOT NULL,
    "externalMessageId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "fromAddress" TEXT NOT NULL,
    "fromName" TEXT,
    "toAddress" TEXT NOT NULL,
    "subject" TEXT,
    "bodySummary" TEXT,
    "bodyHash" TEXT,
    "providerThreadId" TEXT,
    "internetMessageId" TEXT,
    "inReplyTo" TEXT,
    "referencesHeader" TEXT,
    "enquiryId" TEXT,
    "enquiryItemId" TEXT,
    "supplierId" TEXT,
    "supplierQuoteId" TEXT,
    "supplierReplyId" TEXT,
    "buyerId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "reason" TEXT,
    "evidenceJson" TEXT NOT NULL DEFAULT '{}',
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcurementEmailMessage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProcurementEmailMessage_organizationId_provider_direction_externalMessageId_key"
    ON "ProcurementEmailMessage"("organizationId", "provider", "direction", "externalMessageId");
CREATE INDEX "ProcurementEmailMessage_organizationId_status_receivedAt_idx"
    ON "ProcurementEmailMessage"("organizationId", "status", "receivedAt");
CREATE INDEX "ProcurementEmailMessage_enquiryId_idx" ON "ProcurementEmailMessage"("enquiryId");
CREATE INDEX "ProcurementEmailMessage_supplierQuoteId_idx" ON "ProcurementEmailMessage"("supplierQuoteId");
CREATE INDEX "ProcurementEmailMessage_supplierReplyId_idx" ON "ProcurementEmailMessage"("supplierReplyId");
CREATE INDEX "ProcurementEmailMessage_supplierId_direction_idx" ON "ProcurementEmailMessage"("supplierId", "direction");

ALTER TABLE "ProcurementEmailMessage"
    ADD CONSTRAINT "ProcurementEmailMessage_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
