ALTER TABLE "SupplierPriceHistory"
  ADD COLUMN IF NOT EXISTS "purchaseOrderId" TEXT;
