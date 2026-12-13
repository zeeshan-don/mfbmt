-- AlterTable
ALTER TABLE "public"."SupplierOffer" ADD COLUMN     "awaitingConfirmation" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "offerSource" TEXT NOT NULL DEFAULT 'INDEPENDENT',
ADD COLUMN     "parentOfferId" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "public"."DismissedWorkItem" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "userId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DismissedWorkItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."BuyerOffer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "enquiryId" TEXT NOT NULL,
    "enquiryItemId" TEXT,
    "supplierId" TEXT,
    "supplierName" TEXT NOT NULL,
    "scope" TEXT,
    "quantity" DOUBLE PRECISION,
    "quantityUnit" TEXT,
    "price" DOUBLE PRECISION,
    "currency" TEXT,
    "termsJson" TEXT NOT NULL DEFAULT '{}',
    "evidenceJson" TEXT NOT NULL DEFAULT '{}',
    "source" TEXT NOT NULL DEFAULT 'BUYER',
    "status" TEXT NOT NULL DEFAULT 'RECORDED',
    "awaitingConfirmation" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "parentOfferId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuyerOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."PriceComparison" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "enquiryId" TEXT NOT NULL,
    "enquiryItemId" TEXT,
    "buyerOfferId" TEXT,
    "independentOfferId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "differenceJson" TEXT NOT NULL DEFAULT '{}',
    "missingJson" TEXT NOT NULL DEFAULT '[]',
    "differencesJson" TEXT NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PriceComparison_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."CommercialFinding" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "comparisonId" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "difference" DOUBLE PRECISION,
    "currency" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "reason" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "evidenceJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommercialFinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."DecisionPackage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "enquiryId" TEXT NOT NULL,
    "comparisonId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "snapshotJson" TEXT NOT NULL DEFAULT '{}',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DecisionPackage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DismissedWorkItem_organizationId_userId_idx" ON "public"."DismissedWorkItem"("organizationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "DismissedWorkItem_userId_itemKey_key" ON "public"."DismissedWorkItem"("userId", "itemKey");

-- CreateIndex
CREATE INDEX "BuyerOffer_organizationId_enquiryId_idx" ON "public"."BuyerOffer"("organizationId", "enquiryId");

-- CreateIndex
CREATE INDEX "BuyerOffer_enquiryItemId_idx" ON "public"."BuyerOffer"("enquiryItemId");

-- CreateIndex
CREATE INDEX "PriceComparison_organizationId_enquiryId_idx" ON "public"."PriceComparison"("organizationId", "enquiryId");

-- CreateIndex
CREATE INDEX "CommercialFinding_organizationId_comparisonId_idx" ON "public"."CommercialFinding"("organizationId", "comparisonId");

-- CreateIndex
CREATE INDEX "CommercialFinding_status_idx" ON "public"."CommercialFinding"("status");

-- CreateIndex
CREATE INDEX "DecisionPackage_organizationId_enquiryId_idx" ON "public"."DecisionPackage"("organizationId", "enquiryId");

-- CreateIndex
CREATE INDEX "DecisionPackage_status_idx" ON "public"."DecisionPackage"("status");

-- AddForeignKey
ALTER TABLE "public"."DismissedWorkItem" ADD CONSTRAINT "DismissedWorkItem_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DismissedWorkItem" ADD CONSTRAINT "DismissedWorkItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BuyerOffer" ADD CONSTRAINT "BuyerOffer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BuyerOffer" ADD CONSTRAINT "BuyerOffer_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "public"."Enquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BuyerOffer" ADD CONSTRAINT "BuyerOffer_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "public"."Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BuyerOffer" ADD CONSTRAINT "BuyerOffer_parentOfferId_fkey" FOREIGN KEY ("parentOfferId") REFERENCES "public"."BuyerOffer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."PriceComparison" ADD CONSTRAINT "PriceComparison_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."PriceComparison" ADD CONSTRAINT "PriceComparison_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "public"."Enquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CommercialFinding" ADD CONSTRAINT "CommercialFinding_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CommercialFinding" ADD CONSTRAINT "CommercialFinding_comparisonId_fkey" FOREIGN KEY ("comparisonId") REFERENCES "public"."PriceComparison"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CommercialFinding" ADD CONSTRAINT "CommercialFinding_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "public"."User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DecisionPackage" ADD CONSTRAINT "DecisionPackage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DecisionPackage" ADD CONSTRAINT "DecisionPackage_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "public"."Enquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DecisionPackage" ADD CONSTRAINT "DecisionPackage_comparisonId_fkey" FOREIGN KEY ("comparisonId") REFERENCES "public"."PriceComparison"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DecisionPackage" ADD CONSTRAINT "DecisionPackage_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "public"."User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
