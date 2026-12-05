-- Owner-only internal notes on enquiries. Additive and nullable.
ALTER TABLE "public"."Enquiry" ADD COLUMN IF NOT EXISTS "internalNotes" TEXT;

-- CreateTable
CREATE TABLE "public"."AssistantJobWatch" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "conversationId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WATCHING',
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantJobWatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AssistantJobWatch_conversationId_jobId_key" ON "public"."AssistantJobWatch"("conversationId", "jobId");

-- CreateIndex
CREATE INDEX "AssistantJobWatch_organizationId_jobId_status_idx" ON "public"."AssistantJobWatch"("organizationId", "jobId", "status");

-- CreateIndex
CREATE INDEX "AssistantJobWatch_organizationId_userId_status_idx" ON "public"."AssistantJobWatch"("organizationId", "userId", "status");

-- CreateIndex
CREATE INDEX "AssistantJobWatch_organizationId_idx" ON "public"."AssistantJobWatch"("organizationId");

-- AddForeignKey
ALTER TABLE "public"."AssistantJobWatch" ADD CONSTRAINT "AssistantJobWatch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantJobWatch" ADD CONSTRAINT "AssistantJobWatch_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "public"."AssistantConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantJobWatch" ADD CONSTRAINT "AssistantJobWatch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
