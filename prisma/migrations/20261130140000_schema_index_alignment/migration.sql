-- Align the database with prisma/schema.prisma without discarding indexes that
-- earlier migrations created. The 35 single-column indexes from the initial
-- migrations are now declared in the schema, so only the composite indexes the
-- schema asks for (but no migration ever created) are added here.
--
-- IF NOT EXISTS keeps this safe on databases where an index was created by hand.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Approval_organizationId_status_createdAt_idx" ON "public"."Approval"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Attachment_organizationId_enquiryId_idx" ON "public"."Attachment"("organizationId", "enquiryId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AuditLog_organizationId_createdAt_idx" ON "public"."AuditLog"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BackgroundJob_organizationId_status_idx" ON "public"."BackgroundJob"("organizationId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Contact_organizationId_phone_idx" ON "public"."Contact"("organizationId", "phone");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Contact_organizationId_email_idx" ON "public"."Contact"("organizationId", "email");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Enquiry_organizationId_status_idx" ON "public"."Enquiry"("organizationId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Enquiry_organizationId_createdAt_idx" ON "public"."Enquiry"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "EnquiryItem_organizationId_sourcingStatus_idx" ON "public"."EnquiryItem"("organizationId", "sourcingStatus");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ExchangeRate_organizationId_base_quote_fetchedAt_key" ON "public"."ExchangeRate"("organizationId", "base", "quote", "fetchedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "InventoryStock_organizationId_productId_idx" ON "public"."InventoryStock"("organizationId", "productId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_organizationId_processingStatus_idx" ON "public"."Message"("organizationId", "processingStatus");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Notification_organizationId_createdAt_idx" ON "public"."Notification"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Product_organizationId_category_idx" ON "public"."Product"("organizationId", "category");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Supplier_organizationId_name_idx" ON "public"."Supplier"("organizationId", "name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_organizationId_role_isActive_idx" ON "public"."User"("organizationId", "role", "isActive");

-- RenameIndex
-- The original migration used a name longer than PostgreSQL's 63-character
-- identifier limit, so it was silently truncated. Rename it to the name Prisma
-- derives from @@index so schema and database agree.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'ProviderRateCard_organizationId_provider_service_model_billingU'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'ProviderRateCard_organizationId_provider_service_model_bill_idx'
  ) THEN
    ALTER INDEX "public"."ProviderRateCard_organizationId_provider_service_model_billingU"
      RENAME TO "ProviderRateCard_organizationId_provider_service_model_bill_idx";
  END IF;
END
$$;

-- AlterTable
-- These defaults are leftovers from the single-tenant schema. Organization.id
-- defaulting to 'org_mfbmt' would silently reuse the first tenant's id, and
-- AuditLog.organizationId defaulting to '__unset__' would hide a missing tenant
-- instead of leaving it null for a platform event. Customer.updatedAt is written
-- by Prisma (@updatedAt), so the database default is redundant.
ALTER TABLE "public"."AuditLog" ALTER COLUMN "organizationId" DROP DEFAULT;
ALTER TABLE "public"."Customer" ALTER COLUMN "updatedAt" DROP DEFAULT;
ALTER TABLE "public"."Organization" ALTER COLUMN "id" DROP DEFAULT;
