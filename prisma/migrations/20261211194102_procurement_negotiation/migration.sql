-- AlterTable
ALTER TABLE "public"."SupplierQuote" ADD COLUMN     "concessionJson" TEXT,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'RFQ',
ADD COLUMN     "requestedTermsJson" TEXT,
ADD COLUMN     "roundNumber" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "sourceOfferId" TEXT,
ADD COLUMN     "sourceQuoteId" TEXT;

-- AddForeignKey
ALTER TABLE "public"."SupplierQuote" ADD CONSTRAINT "SupplierQuote_sourceQuoteId_fkey" FOREIGN KEY ("sourceQuoteId") REFERENCES "public"."SupplierQuote"("id") ON DELETE SET NULL ON UPDATE CASCADE;
