-- Preserve structured HTML email tables on every commercial inbound pathway.
-- The nullable columns are additive so historical messages remain intact.
ALTER TABLE "SupplierEmailReply" ADD COLUMN "bodyTablesJson" TEXT;
ALTER TABLE "CustomerAcceptanceReview" ADD COLUMN "bodyTablesJson" TEXT;
