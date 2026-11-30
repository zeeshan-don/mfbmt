-- Durable cost accounting for Deep Research. Existing USD estimates remain for
-- historic reporting; these additive AED columns drive new reservations.
ALTER TABLE "ResearchRun"
  ADD COLUMN "reservedCostAed" DECIMAL(18,6) NOT NULL DEFAULT 0,
  ADD COLUMN "estimatedCostAed" DECIMAL(18,6) NOT NULL DEFAULT 0,
  ADD COLUMN "actualCostAed" DECIMAL(18,6) NOT NULL DEFAULT 0,
  ADD COLUMN "unpricedRequests" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "costCoverageStatus" TEXT NOT NULL DEFAULT 'UNPRICED_CEILING';

CREATE TABLE "ResearchBudgetPolicy" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "perRunAed" DECIMAL(18,6) NOT NULL DEFAULT 25,
  "dailyAed" DECIMAL(18,6) NOT NULL DEFAULT 100,
  "monthlyAed" DECIMAL(18,6) NOT NULL DEFAULT 1000,
  "unpricedRequestCeiling" INTEGER NOT NULL DEFAULT 50,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ResearchBudgetPolicy_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProviderRateCard" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "service" TEXT NOT NULL,
  "model" TEXT NOT NULL DEFAULT '*',
  "billingUnit" TEXT NOT NULL,
  "unitPrice" DECIMAL(20,10) NOT NULL,
  "currency" TEXT NOT NULL,
  "effectiveAt" TIMESTAMP(3) NOT NULL,
  "sourceNote" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProviderRateCard_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ResearchCostReservation" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "operationKey" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "service" TEXT NOT NULL,
  "model" TEXT,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "monetaryCovered" BOOLEAN NOT NULL DEFAULT false,
  "requestCount" INTEGER NOT NULL DEFAULT 1,
  "rateCardsJson" TEXT NOT NULL DEFAULT '[]',
  "usageJson" TEXT NOT NULL DEFAULT '{}',
  "reservedCostAed" DECIMAL(18,6) NOT NULL DEFAULT 0,
  "estimatedCostAed" DECIMAL(18,6) NOT NULL DEFAULT 0,
  "actualCostAed" DECIMAL(18,6),
  "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "settledAt" TIMESTAMP(3),
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ResearchCostReservation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ResearchBudgetPolicy_organizationId_key" ON "ResearchBudgetPolicy"("organizationId");
CREATE INDEX "ProviderRateCard_organizationId_provider_service_model_billingUnit_effectiveAt_idx"
  ON "ProviderRateCard"("organizationId", "provider", "service", "model", "billingUnit", "effectiveAt");
CREATE UNIQUE INDEX "ResearchCostReservation_runId_operationKey_key" ON "ResearchCostReservation"("runId", "operationKey");
CREATE INDEX "ResearchCostReservation_organizationId_createdAt_status_idx"
  ON "ResearchCostReservation"("organizationId", "createdAt", "status");
CREATE INDEX "ResearchCostReservation_runId_createdAt_idx" ON "ResearchCostReservation"("runId", "createdAt");

ALTER TABLE "ResearchBudgetPolicy"
  ADD CONSTRAINT "ResearchBudgetPolicy_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProviderRateCard"
  ADD CONSTRAINT "ProviderRateCard_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResearchCostReservation"
  ADD CONSTRAINT "ResearchCostReservation_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResearchCostReservation"
  ADD CONSTRAINT "ResearchCostReservation_runId_fkey"
  FOREIGN KEY ("runId") REFERENCES "ResearchRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
