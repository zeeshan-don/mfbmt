-- Earlier enquiry archiving code relied on columns present in some deployments.
ALTER TABLE "public"."Enquiry" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "public"."Enquiry" ADD COLUMN IF NOT EXISTS "archivedBy" TEXT;

-- CreateTable
CREATE TABLE "public"."ApprovedSellingPrice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "productId" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "amountFils" INTEGER NOT NULL,
    "taxTreatment" TEXT NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "quantityLimit" INTEGER,
    "autoReply" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "approvedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApprovedSellingPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."WhatsAppPriceMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "businessPhoneId" TEXT NOT NULL,
    "peerKey" TEXT NOT NULL,
    "externalMessageId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "body" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "reviewStatus" TEXT NOT NULL DEFAULT 'UNREVIEWED',
    "observationsJson" TEXT NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppPriceMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."CustomerPriceReply" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "messageId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit" TEXT NOT NULL,
    "priceVersion" TIMESTAMP(3) NOT NULL,
    "body" TEXT NOT NULL,
    "exactTextMatch" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "lastDetail" TEXT,
    "quotationRequestedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerPriceReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ApprovedSellingPrice_productId_key" ON "public"."ApprovedSellingPrice"("productId");

-- CreateIndex
CREATE INDEX "ApprovedSellingPrice_organizationId_idx" ON "public"."ApprovedSellingPrice"("organizationId");

-- CreateIndex
CREATE INDEX "WhatsAppPriceMessage_organizationId_businessPhoneId_peerKey_idx" ON "public"."WhatsAppPriceMessage"("organizationId", "businessPhoneId", "peerKey", "occurredAt");

-- CreateIndex
CREATE INDEX "WhatsAppPriceMessage_organizationId_direction_occurredAt_idx" ON "public"."WhatsAppPriceMessage"("organizationId", "direction", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppPriceMessage_organizationId_businessPhoneId_externa_key" ON "public"."WhatsAppPriceMessage"("organizationId", "businessPhoneId", "externalMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerPriceReply_messageId_key" ON "public"."CustomerPriceReply"("messageId");

-- CreateIndex
CREATE INDEX "CustomerPriceReply_organizationId_status_createdAt_idx" ON "public"."CustomerPriceReply"("organizationId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "public"."ApprovedSellingPrice" ADD CONSTRAINT "ApprovedSellingPrice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ApprovedSellingPrice" ADD CONSTRAINT "ApprovedSellingPrice_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."WhatsAppPriceMessage" ADD CONSTRAINT "WhatsAppPriceMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CustomerPriceReply" ADD CONSTRAINT "CustomerPriceReply_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CustomerPriceReply" ADD CONSTRAINT "CustomerPriceReply_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "public"."Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CustomerPriceReply" ADD CONSTRAINT "CustomerPriceReply_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

