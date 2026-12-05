-- CreateTable
CREATE TABLE "public"."AssistantConversation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'New conversation',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."AssistantMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'OWNER',
    "content" TEXT NOT NULL,
    "stepsJson" TEXT NOT NULL DEFAULT '[]',
    "traceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."AssistantPendingAction" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL DEFAULT '__unset__',
    "conversationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "argsJson" TEXT NOT NULL,
    "preview" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "resultJson" TEXT,
    "error" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantPendingAction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AssistantConversation_organizationId_userId_lastMessageAt_idx" ON "public"."AssistantConversation"("organizationId", "userId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "AssistantConversation_organizationId_status_idx" ON "public"."AssistantConversation"("organizationId", "status");

-- CreateIndex
CREATE INDEX "AssistantConversation_organizationId_idx" ON "public"."AssistantConversation"("organizationId");

-- CreateIndex
CREATE INDEX "AssistantMessage_organizationId_conversationId_createdAt_idx" ON "public"."AssistantMessage"("organizationId", "conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "AssistantMessage_organizationId_idx" ON "public"."AssistantMessage"("organizationId");

-- CreateIndex
CREATE INDEX "AssistantPendingAction_organizationId_conversationId_status_idx" ON "public"."AssistantPendingAction"("organizationId", "conversationId", "status");

-- CreateIndex
CREATE INDEX "AssistantPendingAction_organizationId_userId_status_idx" ON "public"."AssistantPendingAction"("organizationId", "userId", "status");

-- CreateIndex
CREATE INDEX "AssistantPendingAction_organizationId_idx" ON "public"."AssistantPendingAction"("organizationId");

-- AddForeignKey
ALTER TABLE "public"."AssistantConversation" ADD CONSTRAINT "AssistantConversation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantConversation" ADD CONSTRAINT "AssistantConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantMessage" ADD CONSTRAINT "AssistantMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantMessage" ADD CONSTRAINT "AssistantMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "public"."AssistantConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantPendingAction" ADD CONSTRAINT "AssistantPendingAction_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantPendingAction" ADD CONSTRAINT "AssistantPendingAction_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "public"."AssistantConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."AssistantPendingAction" ADD CONSTRAINT "AssistantPendingAction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
