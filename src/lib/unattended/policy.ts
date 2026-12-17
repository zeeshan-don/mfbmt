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
}>;

function normalizePolicy(row: SourcingPolicyRecord): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  };
}

export async function getSourcingPolicy(): Promise<SourcingPolicyRecord | null> {
  const row = await db.sourcingPolicy.findFirst();
  return row ? normalizePolicy(row as unknown as SourcingPolicyRecord) : null;
}

export async function hasUnattendedPolicy(): Promise<boolean> {
  const count = await db.sourcingPolicy.count();
  return count > 0;
}

const clampInt = (value: number | undefined, fallback: number, min: number, max: number) =>
  value == null || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.round(value)));

export async function saveSourcingPolicy(
  input: SourcingPolicyInput,
  actor: { id?: string | null; label?: string | null } = {},
): Promise<SourcingPolicyRecord> {
  const current = await getSourcingPolicy();
  const base: SourcingPolicyRecord =
    current ??
    normalizePolicy((await db.sourcingPolicy.create({
      data: {
        organizationId: await requireTenantId(),
        // Every consequential live permission starts disabled.
        outreachEnabled: false,
        followUpEnabled: false,
        negotiationEnabled: false,
        customerQuotingEnabled: false,
        purchasingEnabled: false,
        resaleMode: false,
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
