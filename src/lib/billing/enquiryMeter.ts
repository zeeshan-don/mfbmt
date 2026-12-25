import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { requireTenantId } from "../tenant";

type MeterClient = Prisma.TransactionClient | typeof db;

const BILLABLE_CLASSIFICATIONS = new Set(["RFQ", "DEMAND", "ENQUIRY"]);
const NON_BILLABLE_STATUSES = new Set(["IGNORED", "REJECTED"]);

export type BillableEnquiryInput = {
  organizationId?: string;
  enquiryId: string;
  publicRef: string;
  channel: string;
  sourceMessageId?: string | null;
  classification?: string | null;
  status?: string | null;
  demandKind?: string | null;
  isDuplicate?: boolean;
  isSupplierReply?: boolean;
  isNegotiation?: boolean;
  isFollowUp?: boolean;
  isClarification?: boolean;
  isRetry?: boolean;
};

export type BillableEnquiryResult =
  | { billed: true; created: boolean; recordId: string }
  | { billed: false; reason: string };

/**
 * Pure eligibility guard for billable-enquiry metering.
 * Counts ONLY unique genuine DEMAND enquiries: never supplier replies,
 * duplicates, negotiations, follow-ups, clarifications, or retries.
 */
export function isBillableDemandEnquiry(input: BillableEnquiryInput): { eligible: boolean; reason?: string } {
  if (!input.enquiryId?.trim()) return { eligible: false, reason: "MISSING_ENQUIRY_ID" };
  if (input.isDuplicate) return { eligible: false, reason: "DUPLICATE" };
  if (input.isSupplierReply) return { eligible: false, reason: "SUPPLIER_REPLY" };
  if (input.isNegotiation) return { eligible: false, reason: "NEGOTIATION" };
  if (input.isFollowUp) return { eligible: false, reason: "FOLLOW_UP" };
  if (input.isClarification) return { eligible: false, reason: "CLARIFICATION" };
  if (input.isRetry) return { eligible: false, reason: "RETRY" };
  const status = (input.status ?? "").trim().toUpperCase();
  if (status && NON_BILLABLE_STATUSES.has(status)) return { eligible: false, reason: "NON_BILLABLE_STATUS" };
  const kind = (input.demandKind ?? "").trim().toUpperCase();
  if (kind && kind !== "DEMAND") return { eligible: false, reason: "NON_DEMAND_KIND" };
  const cls = (input.classification ?? "DEMAND").trim().toUpperCase();
  if (!BILLABLE_CLASSIFICATIONS.has(cls)) return { eligible: false, reason: "NON_DEMAND_CLASSIFICATION" };
  return { eligible: true };
}

/**
 * Idempotently records a single billable usage row for a genuine DEMAND enquiry.
 * Repeated calls for the same enquiryId (e.g. retries, clarifications, follow-ups)
 * never create a second record.
 */
export async function recordBillableEnquiryUsage(
  input: BillableEnquiryInput,
  client: MeterClient = db,
): Promise<BillableEnquiryResult> {
  const eligibility = isBillableDemandEnquiry(input);
  if (!eligibility.eligible) {
    return { billed: false, reason: eligibility.reason ?? "NOT_ELIGIBLE" };
  }
  const organizationId = input.organizationId ?? (await requireTenantId());
  const existing = await client.billableEnquiryUsage.findUnique({
    where: { enquiryId: input.enquiryId },
    select: { id: true, organizationId: true },
  });
  if (existing) {
    if (existing.organizationId !== organizationId) {
      return { billed: false, reason: "TENANT_MISMATCH" };
    }
    return { billed: true, created: false, recordId: existing.id };
  }
  try {
    const created = await client.billableEnquiryUsage.create({
      data: {
        organizationId,
        enquiryId: input.enquiryId,
        publicRef: input.publicRef,
        sourceMessageId: input.sourceMessageId ?? null,
        channel: input.channel,
        demandKind: "DEMAND",
      },
      select: { id: true },
    });
    return { billed: true, created: true, recordId: created.id };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "P2002") {
      const raced = await client.billableEnquiryUsage.findUnique({
        where: { enquiryId: input.enquiryId },
        select: { id: true, organizationId: true },
      });
      if (raced && raced.organizationId === organizationId) {
        return { billed: true, created: false, recordId: raced.id };
      }
    }
    throw error;
  }
}

export async function countBillableEnquiries(
  range: { gte: Date; lt: Date },
  client: MeterClient = db,
): Promise<number> {
  return client.billableEnquiryUsage.count({
    where: { billedAt: range },
  });
}
