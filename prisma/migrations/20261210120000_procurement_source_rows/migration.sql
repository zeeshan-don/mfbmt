ALTER TABLE "EnquiryItem"
  ADD COLUMN "sourceKey" TEXT,
  ADD COLUMN "retiredAt" TIMESTAMP(3),
  ALTER COLUMN "quantity" DROP NOT NULL,
  ALTER COLUMN "unit" DROP NOT NULL;

CREATE UNIQUE INDEX "EnquiryItem_enquiryId_sourceKey_key" ON "EnquiryItem"("enquiryId", "sourceKey");
CREATE INDEX "EnquiryItem_organizationId_enquiryId_retiredAt_idx" ON "EnquiryItem"("organizationId", "enquiryId", "retiredAt");
