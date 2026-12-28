import type {Prisma} from "@prisma/client";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { writeAudit } from "../audit";
import { stringifyJson } from "../json";
import { sourcingNow } from "./clock";

export type SourcingPolicyRecord = {
  id: string;
  organizationId: string;
  version: number;
  outreachEnabled: boolean;
  followUpEnabled: boolean;
  negotiationEnabled: boolean;
  customerQuotingEnabled: boolean;
  purchasingEnabled: boolean;
  resaleMode: boolean;
  maxItemsPerEnquiry: number;
  maxNegotiationRounds: number;
  maxOrderValueAed: number | null;
  maxEnquiryExposureAed: number | null;
  maxOrdersPerSupplier: number;
  allowSplitFulfilment: boolean;
  allowSurplusPurchases: boolean;
  planningDeadlineHours: number;
  quoteValidityDays: number;
  markupPct: number;
  marginFloorPct: number;
  escalationJson: string;
  sourcingMode: string;
  commercialWorkflow: string;
  businessTimezone: string;
  roundTimesJson: string;
  businessDaysJson: string;
  holidaysJson: string;
  maxWaitHours: number;
  maxLinesPerRound: number;
  batchAttachmentThreshold: number;
  pausedAt: Date | null;
  pausedBy: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SourcingPolicyInput = Partial<{
  outreachEnabled: boolean;
  followUpEnabled: boolean;
  negotiationEnabled: boolean;
  customerQuotingEnabled: boolean;
  purchasingEnabled: boolean;
  resaleMode: boolean;
  maxItemsPerEnquiry: number;
  maxNegotiationRounds: number;
  maxOrderValueAed: number | null;
  maxEnquiryExposureAed: number | null;
  maxOrdersPerSupplier: number;
  allowSplitFulfilment: boolean;
  allowSurplusPurchases: boolean;
  planningDeadlineHours: number;
  quoteValidityDays: number;
  markupPct: number;
  marginFloorPct: number;
  escalationJson: string;
  paused: boolean;
  sourcingMode: string;
  commercialWorkflow: string;
  businessTimezone: string;
  roundTimesJson: string;
  businessDaysJson: string;
  holidaysJson: string;
  maxWaitHours: number;
  maxLinesPerRound: number;
  batchAttachmentThreshold: number;
}>;

function normalizePolicy(row: SourcingPolicyRecord): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  };
}

/**
 * App-wide default for an ACTIVE organization that has no sourcing policy row.
 * Supplier discovery, RFQs, follow-ups and negotiations run automatically;
 * customer quotations and supplier purchase orders stay behind owner approval
 * (OWNER_APPROVAL workflow, quoting/purchasing standing permissions disabled).
 * An existing policy row is never modified by this default.
 */
export const DEFAULT_ACTIVE_SOURCING_POLICY = {
  outreachEnabled: true,
  followUpEnabled: true,
  negotiationEnabled: true,
  customerQuotingEnabled: false,
  purchasingEnabled: false,
  resaleMode: false,
  sourcingMode: "LEGACY_ENQUIRY",
  commercialWorkflow: "OWNER_APPROVAL",
} as const;

/**
 * Creates the default policy only when the current tenant is ACTIVE and has no
 * policy row. Suspended or archived organizations, and any organization that
 * already has a policy (including paused or explicitly disabled ones), are left
 * exactly as they are.
 */
export async function ensureDefaultSourcingPolicyForActiveOrganization(): Promise<boolean> {
  const organizationId = await requireTenantId();
  if ((await db.sourcingPolicy.count()) > 0) return false;
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { status: true } });
  if (organization?.status !== "ACTIVE") return false;
  const created = await db.sourcingPolicy.createMany({
    data: [{ organizationId, ...DEFAULT_ACTIVE_SOURCING_POLICY }],
    skipDuplicates: true,
  });
  if (created.count === 1) {
    await writeAudit({
      actorLabel: "system",
      action: "sourcing_policy.default_created",
      entityType: "SourcingPolicy",
      entityId: organizationId,
      meta: { ...DEFAULT_ACTIVE_SOURCING_POLICY, reason: "Active organization had no sourcing policy." },
    }).catch(() => undefined);
  }
  return created.count === 1;
}

/** Read existing policy without default creation for read-only previews. */
export async function readExistingSourcingPolicy(client:Pick<Prisma.TransactionClient,"sourcingPolicy">,organizationId:string){
  const row=await client.sourcingPolicy.findFirst({where:{organizationId}});return row?normalizePolicy(row as unknown as SourcingPolicyRecord):null;
}
export async function getSourcingPolicy(): Promise<SourcingPolicyRecord | null> {
  let row = await db.sourcingPolicy.findFirst();
  if (!row && (await ensureDefaultSourcingPolicyForActiveOrganization())) row = await db.sourcingPolicy.findFirst();
  return row ? normalizePolicy(row as unknown as SourcingPolicyRecord) : null;
}

export async function hasUnattendedPolicy(): Promise<boolean> {
  const count = await db.sourcingPolicy.count();
  if (count > 0) return true;
  return ensureDefaultSourcingPolicyForActiveOrganization();
}

const clampInt = (value: number | undefined, fallback: number, min: number, max: number) =>
  value == null || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.round(value)));

export async function saveSourcingPolicy(
  input: SourcingPolicyInput,
  actor: { id?: string | null; label?: string | null } = {},
): Promise<SourcingPolicyRecord> {
  const current = await getSourcingPolicy();
  const tenantId = await requireTenantId();
  const tenantActive =
    (await db.organization.findUnique({ where: { id: tenantId }, select: { status: true } }))?.status === "ACTIVE";
  const base: SourcingPolicyRecord =
    current ??
    normalizePolicy((await db.sourcingPolicy.create({
      data: {
        organizationId: tenantId,
        // First policy row for an active organization: app-wide supplier
        // automation default. Customer quotations and supplier POs stay
        // owner-approved. A non-active organization never gets automation here.
        ...(tenantActive
          ? DEFAULT_ACTIVE_SOURCING_POLICY
          : { commercialWorkflow: "OWNER_APPROVAL", outreachEnabled: false, followUpEnabled: false, negotiationEnabled: false }),
      },
    })) as unknown as SourcingPolicyRecord);

  const next = {
    version: base.version + 1,
    outreachEnabled: input.outreachEnabled ?? base.outreachEnabled,
    followUpEnabled: input.followUpEnabled ?? base.followUpEnabled,
    negotiationEnabled: input.negotiationEnabled ?? base.negotiationEnabled,
    customerQuotingEnabled: input.customerQuotingEnabled ?? base.customerQuotingEnabled,
    purchasingEnabled: input.purchasingEnabled ?? base.purchasingEnabled,
    resaleMode: input.resaleMode ?? base.resaleMode,
    maxItemsPerEnquiry: clampInt(input.maxItemsPerEnquiry, base.maxItemsPerEnquiry, 1, 50),
    maxNegotiationRounds: clampInt(input.maxNegotiationRounds, base.maxNegotiationRounds, 0, 5),
    maxOrderValueAed: input.maxOrderValueAed === undefined ? base.maxOrderValueAed : input.maxOrderValueAed,
    maxEnquiryExposureAed:
      input.maxEnquiryExposureAed === undefined ? base.maxEnquiryExposureAed : input.maxEnquiryExposureAed,
    maxOrdersPerSupplier: clampInt(input.maxOrdersPerSupplier, base.maxOrdersPerSupplier, 1, 100),
    allowSplitFulfilment: input.allowSplitFulfilment ?? base.allowSplitFulfilment,
    allowSurplusPurchases: input.allowSurplusPurchases ?? base.allowSurplusPurchases,
    planningDeadlineHours: clampInt(input.planningDeadlineHours, base.planningDeadlineHours, 1, 720),
    quoteValidityDays: clampInt(input.quoteValidityDays, base.quoteValidityDays, 1, 365),
    markupPct: input.markupPct == null ? base.markupPct : Math.max(0, input.markupPct),
    marginFloorPct: input.marginFloorPct == null ? base.marginFloorPct : Math.max(0, Math.min(95, input.marginFloorPct)),
    escalationJson: input.escalationJson ?? base.escalationJson,
    sourcingMode:
      input.sourcingMode === "COMPANY_ROUNDS" || input.sourcingMode === "LEGACY_ENQUIRY"
        ? input.sourcingMode
        : base.sourcingMode,
    commercialWorkflow:
      input.commercialWorkflow === "OWNER_APPROVAL" || input.commercialWorkflow === "LEGACY_STANDING"
        ? input.commercialWorkflow
        : base.commercialWorkflow,
    businessTimezone: normalizeTimezone(input.businessTimezone ?? base.businessTimezone),
    roundTimesJson: normalizeRoundTimes(input.roundTimesJson ?? base.roundTimesJson),
    businessDaysJson: normalizeBusinessDays(input.businessDaysJson ?? base.businessDaysJson),
    holidaysJson: normalizeHolidays(input.holidaysJson ?? base.holidaysJson),
    maxWaitHours: clampInt(input.maxWaitHours, base.maxWaitHours, 1, 168),
    maxLinesPerRound: clampInt(input.maxLinesPerRound, base.maxLinesPerRound, 50, 5000),
    batchAttachmentThreshold: clampInt(input.batchAttachmentThreshold, base.batchAttachmentThreshold, 5, 500),
    pausedAt: input.paused === true ? sourcingNow() : input.paused === false ? null : base.pausedAt,
    pausedBy: input.paused === true ? (actor.label ?? "system") : input.paused === false ? null : base.pausedBy,
    updatedById: actor.id ?? null,
  };

  const updated = await db.sourcingPolicy.update({
    where: { id: base.id },
    data: next as never,
  });
  await writeAudit({
    actorId: actor.id ?? null,
    actorLabel: actor.label ?? "system",
    action: "sourcing_policy.updated",
    entityType: "SourcingPolicy",
    entityId: base.id,
    meta: { version: next.version, changed: Object.keys(input) },
  });
  return normalizePolicy(updated as unknown as SourcingPolicyRecord);
}

function normalizeTimezone(value: string): string {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value }).format(new Date());
    return value;
  } catch {
    return "Asia/Dubai";
  }
}

function normalizeRoundTimes(value: string): string {
  const parsed = (() => {
    try {
      const list = JSON.parse(value);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  })();
  const valid = parsed
    .map((entry) => String(entry).trim())
    .filter((entry) => /^([01]\d|2[0-3]):[0-5]\d$/.test(entry));
  return JSON.stringify([...new Set(valid)].sort());
}

function normalizeBusinessDays(value: string): string {
  const parsed = (() => {
    try {
      const list = JSON.parse(value);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  })();
  const days = [...new Set(parsed.map((entry) => Number(entry)).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))].sort();
  return JSON.stringify(days.length > 0 ? days : [1, 2, 3, 4, 5]);
}

function normalizeHolidays(value: string): string {
  const parsed = (() => {
    try {
      const list = JSON.parse(value);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  })();
  const days = [...new Set(parsed.map((entry) => String(entry).trim()).filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry)))].sort();
  return JSON.stringify(days);
}

export function isCompanyRoundMode(policy: SourcingPolicyRecord | null): boolean {
  return policy?.sourcingMode === "COMPANY_ROUNDS";
}

export function isOwnerApprovalWorkflow(policy: SourcingPolicyRecord | null): boolean {
  return policy?.commercialWorkflow === "OWNER_APPROVAL";
}

export type PermissionDecision = { allowed: boolean; reason?: string };

export function outreachPermission(policy: SourcingPolicyRecord | null): PermissionDecision {
  if (!policy) return { allowed: false, reason: "No sourcing policy is configured." };
  if (policy.pausedAt) return { allowed: false, reason: "Sourcing automation is paused." };
  if (!policy.outreachEnabled) return { allowed: false, reason: "Supplier outreach permission is disabled." };
  return { allowed: true };
}

export function followUpPermission(policy: SourcingPolicyRecord | null): PermissionDecision {
  const outreach = outreachPermission(policy);
  if (!outreach.allowed) return outreach;
  if (!policy!.followUpEnabled) return { allowed: false, reason: "Follow-up permission is disabled." };
  return { allowed: true };
}

export function negotiationPermission(policy: SourcingPolicyRecord | null): PermissionDecision {
  const followUp = followUpPermission(policy);
  if (!followUp.allowed) return followUp;
  if (!policy!.negotiationEnabled) return { allowed: false, reason: "Negotiation permission is disabled." };
  if (policy!.maxNegotiationRounds < 1) return { allowed: false, reason: "Negotiation rounds are set to zero." };
  return { allowed: true };
}

export function customerQuotingPermission(policy: SourcingPolicyRecord | null): PermissionDecision {
  if (!policy) return { allowed: false, reason: "No sourcing policy is configured." };
  if (policy.pausedAt) return { allowed: false, reason: "Sourcing automation is paused." };
  if (!policy.resaleMode) return { allowed: false, reason: "Resale mode is disabled." };
  if (!policy.customerQuotingEnabled) return { allowed: false, reason: "Customer quoting permission is disabled." };
  return { allowed: true };
}

export function purchasingPermission(policy: SourcingPolicyRecord | null): PermissionDecision {
  const quoting = customerQuotingPermission(policy);
  if (!quoting.allowed) return quoting;
  if (!policy!.purchasingEnabled) return { allowed: false, reason: "Purchasing permission is disabled." };
  return { allowed: true };
}

export function policyDecisionJson(policy: SourcingPolicyRecord | null, decision: PermissionDecision): string {
  return stringifyJson({
    policyId: policy?.id ?? null,
    policyVersion: policy?.version ?? null,
    allowed: decision.allowed,
    reason: decision.reason ?? null,
    evaluatedAt: sourcingNow().toISOString(),
    simulatedClock: false,
  });
}
