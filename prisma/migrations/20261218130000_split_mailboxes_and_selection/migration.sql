-- Additive release: split Sales/Procurement mailboxes and owner offer overrides.
-- Safe for existing single-mailbox tenants; no existing rows are rewritten.

CREATE TABLE IF NOT EXISTS "MailboxConnection" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT '__unset__',
  "role" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'MICROSOFT365',
  "address" TEXT NOT NULL,
  "displayName" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DISCONNECTED',
  "configJson" TEXT NOT NULL DEFAULT '{}',
  "secretsJson" TEXT NOT NULL DEFAULT '{}',
  "lastError" TEXT,
  "lastSyncAt" TIMESTAMP(3),
  "lastSuccessAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MailboxConnection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MailboxConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "MailboxConnection_organizationId_role_key"
  ON "MailboxConnection"("organizationId", "role");
CREATE INDEX IF NOT EXISTS "MailboxConnection_organizationId_address_idx"
  ON "MailboxConnection"("organizationId", "address");

ALTER TABLE "Approval"
  ADD COLUMN IF NOT EXISTS "boundMailboxRole" TEXT;

ALTER TABLE "SourcingAllocationPlan"
  ADD COLUMN IF NOT EXISTS "overridesJson" TEXT NOT NULL DEFAULT '{}';

ALTER TABLE "SourcingMessage"
  ADD COLUMN IF NOT EXISTS "mailboxRole" TEXT,
  ADD COLUMN IF NOT EXISTS "senderAddress" TEXT;

ALTER TABLE "SupplierEmailReply"
  ADD COLUMN IF NOT EXISTS "mailboxRole" TEXT,
  ADD COLUMN IF NOT EXISTS "mailboxAddress" TEXT;

ALTER TABLE "CustomerAcceptanceReview"
  ADD COLUMN IF NOT EXISTS "mailboxRole" TEXT,
  ADD COLUMN IF NOT EXISTS "mailboxAddress" TEXT;
