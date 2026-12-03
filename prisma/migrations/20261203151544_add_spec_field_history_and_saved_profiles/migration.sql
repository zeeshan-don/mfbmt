-- CreateTable
CREATE TABLE "public"."SpecFieldHistory" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "enquiryItemId" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "previousValue" TEXT,
    "source" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpecFieldHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."SavedProfile" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "customerId" TEXT,
    "name" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "sourceLabel" TEXT NOT NULL DEFAULT 'PROFILE',
    "valuesJson" TEXT NOT NULL,
    "description" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SpecFieldHistory_enquiryItemId_field_idx" ON "public"."SpecFieldHistory"("enquiryItemId", "field");

-- CreateIndex
CREATE INDEX "SpecFieldHistory_organizationId_createdAt_idx" ON "public"."SpecFieldHistory"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SavedProfile_organizationId_family_idx" ON "public"."SavedProfile"("organizationId", "family");

-- CreateIndex
CREATE INDEX "SavedProfile_organizationId_customerId_idx" ON "public"."SavedProfile"("organizationId", "customerId");

-- AddForeignKey
ALTER TABLE "public"."SpecFieldHistory" ADD CONSTRAINT "SpecFieldHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."SpecFieldHistory" ADD CONSTRAINT "SpecFieldHistory_enquiryItemId_fkey" FOREIGN KEY ("enquiryItemId") REFERENCES "public"."EnquiryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."SavedProfile" ADD CONSTRAINT "SavedProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."SavedProfile" ADD CONSTRAINT "SavedProfile_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "public"."Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
