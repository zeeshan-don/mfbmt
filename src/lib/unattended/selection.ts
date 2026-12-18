import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { writeAudit } from "../audit";
import { sourcingNow } from "./clock";
import { parseJson, stringifyJson } from "../json";
import { computeAllocationCandidate, isVerifiedOfferSpecification, type AllocationPreview, type AllocationSummary } from "./allocation";

export type OfferSelectionCheck =
  | { ok: true; offer: Awaited<ReturnType<typeof db.sourcingOfferVersion.findFirst>> & object }
  | { ok: false; reason: string };

/** Validates that one offer version can be applied to its exact enquiry line. */
export async function validateOfferForSelection(
  enquiryId: string,
  offerVersionId: string,
  client: Pick<Prisma.TransactionClient, "sourcingOfferVersion"> = db,
): Promise<OfferSelectionCheck> {
  const offer = await client.sourcingOfferVersion.findFirst({ where: { id: offerVersionId, enquiryId } });
  if (!offer) return { ok: false, reason: "That offer version was not found on this enquiry." };
  if (offer.status !== "VALID") return { ok: false, reason: "That offer version is no longer valid." };
  if (!offer.eligible) return { ok: false, reason: offer.exclusionReason ?? "That offer version is not eligible." };
  if (offer.responseStatus !== "QUOTED") {
    return { ok: false, reason: "That supplier did not quote this line, so it cannot be selected." };
  }
  if (!isVerifiedOfferSpecification(offer.matchStatus)) {
    return { ok: false, reason: "That offer does not have a verified specification match and cannot be selected." };
  }
  if (offer.validityDate && offer.validityDate.getTime() < sourcingNow().getTime()) {
    return { ok: false, reason: "That offer has expired and cannot be selected." };
  }
  if (offer.unitPrice == null || Number(offer.unitPrice) <= 0) {
    return { ok: false, reason: "That offer has no verified unit price." };
  }
  return { ok: true, offer };
}

async function currentOverrides(
  enquiryId: string,
  client: Pick<Prisma.TransactionClient, "sourcingAllocationPlan"> = db,
): Promise<Record<string, string>> {
  const latestPlan = await client.sourcingAllocationPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
    select: { overridesJson: true },
  });
  return parseJson<Record<string, string>>(latestPlan?.overridesJson ?? "{}", {});
}

export type OfferSelectionPreview =
  | {
      ok: true;
      offerVersionId: string;
      enquiryItemId: string;
      offerVersionIds: Record<string, string>;
      previous: { planId: string | null; version: number; status: string; standardTotal: number | null; fasterTotal: number | null };
      preview: AllocationPreview;
    }
  | { ok: false; error: string };

/** Recalculates the whole basket with the chosen offer pinned, without writing. */
export async function previewOfferSelection(input: {
  enquiryId: string;
  offerVersionId: string;
}): Promise<OfferSelectionPreview> {
  const check = await validateOfferForSelection(input.enquiryId, input.offerVersionId);
  if (!check.ok) return { ok: false, error: check.reason };
  const offer = check.offer;
  const base = await currentOverrides(input.enquiryId);
  const nextOverrides = { ...base, [offer.enquiryItemId]: offer.id };
  const latestPlan = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId: input.enquiryId },
    orderBy: { version: "desc" },
  });
  try {
    const computed = await computeAllocationCandidate(input.enquiryId, {
      overrides: nextOverrides,
      strict: true,
      preview: true,
    });
    if (!computed.preview) return { ok: false, error: "The basket preview could not be calculated." };
    return {
      ok: true,
      offerVersionId: offer.id,
      enquiryItemId: offer.enquiryItemId,
      offerVersionIds: nextOverrides,
      previous: {
        planId: latestPlan?.id ?? null,
        version: latestPlan?.version ?? 0,
        status: latestPlan?.status ?? "NONE",
        standardTotal: latestPlan?.standardTotal == null ? null : Number(latestPlan.standardTotal),
        fasterTotal: latestPlan?.fasterTotal == null ? null : Number(latestPlan.fasterTotal),
      },
      preview: computed.preview,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The selected offer could not be applied." };
  }
}

/** A previous decision cannot safely be rewritten while a quote or PO may still go out. */
async function findApprovedOrInFlightDocument(enquiryId: string, client: Prisma.TransactionClient): Promise<boolean> {
  const [quotes, purchaseOrders, message] = await Promise.all([
    client.customerQuotation.findMany({
      where: { enquiryId, sentAt: null, status: { in: ["DRAFT", "AWAITING_APPROVAL", "APPROVED"] } },
      select: { id: true, status: true },
    }),
    client.purchaseOrder.findMany({
      where: {
        salesOrder: { OR: [{ enquiryId }, { quotation: { enquiryId } }] },
        sentAt: null,
        status: { in: ["AWAITING_APPROVAL", "APPROVED"] },
      },
      select: { id: true, status: true },
    }),
    client.sourcingMessage.findFirst({
      where: {
        enquiryId,
        kind: { in: ["CUSTOMER_QUOTE", "CUSTOMER_PO"] },
        status: { in: ["QUEUED", "SENDING", "UNCERTAIN", "FAILED_SAFE"] },
      },
      select: { id: true },
    }),
  ]);
  if (message || [...quotes, ...purchaseOrders].some((row) => row.status === "APPROVED")) return true;
  if (!quotes.length && !purchaseOrders.length) return false;
  const approval = await client.approval.findFirst({
    where: {
      status: "APPROVED",
      invalidatedAt: null,
      OR: [
        { type: "CUSTOMER_QUOTATION", entityId: { in: quotes.map((row) => row.id) } },
        { type: "SUPPLIER_PO", entityId: { in: purchaseOrders.map((row) => row.id) } },
      ],
    },
    select: { id: true },
  });
  return Boolean(approval);
}

export type OfferSelectionApply =
  | {
      ok: true;
      planId: string;
      version: number;
      offerVersionIds: Record<string, string>;
      offerVersionId: string;
      enquiryItemId: string;
      summary: AllocationSummary;
      invalidatedApprovals: number;
    }
  | { ok: false; error: string };

/**
 * Applies the owner's offer choice as an exact offer-version constraint on its
 * line, recalculates and persists the whole basket, and invalidates pending
 * approvals whose terms changed. It never sends any message or creates a PO.
 */
export async function applyOfferSelection(input: {
  enquiryId: string;
  offerVersionId: string;
  actorId?: string | null;
  actorLabel?: string | null;
}): Promise<OfferSelectionApply> {
  try {
    const applied = await db.$transaction<OfferSelectionApply>(async (tx) => {
      await lockCommercialEnquiry(tx, input.enquiryId);
      const check = await validateOfferForSelection(input.enquiryId, input.offerVersionId, tx);
      if (!check.ok) return { ok: false, error: check.reason };
      if (await findApprovedOrInFlightDocument(input.enquiryId, tx)) {
        return {
          ok: false,
          error: "A related quotation or purchase order is approved or queued but not confirmed sent. Resolve that document before changing the selected offer.",
        };
      }
      const offer = check.offer;
      const base = await currentOverrides(input.enquiryId, tx);
      const nextOverrides = { ...base, [offer.enquiryItemId]: offer.id };
      const computed = await computeAllocationCandidate(input.enquiryId, {
        overrides: nextOverrides,
        strict: true,
        client: tx,
      });
      const reason = `Owner selected offer version ${offer.id} (${offer.supplierName}) for line ${offer.enquiryItemId}; terms changed and fresh approval is required.`;
      const [quotations, purchaseOrders] = await Promise.all([
        tx.customerQuotation.findMany({ where: { enquiryId: input.enquiryId }, select: { id: true } }),
        tx.purchaseOrder.findMany({
          where: { salesOrder: { OR: [{ enquiryId: input.enquiryId }, { quotation: { enquiryId: input.enquiryId } }] } },
          select: { id: true },
        }),
      ]);
      const invalidated = await tx.approval.updateMany({
        where: {
          status: "PENDING",
          OR: [
            { enquiryId: input.enquiryId },
            { type: "CUSTOMER_QUOTATION", entityId: { in: quotations.map((row) => row.id) } },
            { type: "SUPPLIER_PO", entityId: { in: purchaseOrders.map((row) => row.id) } },
          ],
        },
        data: { status: "CHANGES_REQUESTED", invalidatedAt: sourcingNow(), invalidatedReason: reason },
      });
      await tx.sourcingEvent.create({
        data: {
          enquiryId: input.enquiryId,
          type: "allocation.offer_selected",
          payloadJson: stringifyJson({
            planId: computed.plan.id,
            version: computed.plan.version,
            offerVersionId: offer.id,
            enquiryItemId: offer.enquiryItemId,
            supplierName: offer.supplierName,
            overrides: nextOverrides,
            standardTotal: computed.summary.standardTotal,
            fasterTotal: computed.summary.fasterTotal,
          }),
        },
      });
      return {
        ok: true,
        planId: computed.plan.id,
        version: computed.plan.version,
        offerVersionIds: nextOverrides,
        offerVersionId: offer.id,
        enquiryItemId: offer.enquiryItemId,
        summary: computed.summary,
        invalidatedApprovals: invalidated.count,
      };
    }, { timeout: 15_000 });
    if (applied.ok) {
      await writeAudit({
        action: "sourcing_allocation.offer_selected",
        entityType: "SourcingOfferVersion",
        entityId: applied.offerVersionId,
        actorId: input.actorId ?? null,
        actorLabel: input.actorLabel ?? "Owner",
        meta: {
          planId: applied.planId,
          version: applied.version,
          enquiryId: input.enquiryId,
          offerVersionId: applied.offerVersionId,
          enquiryItemId: applied.enquiryItemId,
          invalidatedApprovals: applied.invalidatedApprovals,
        },
      }).catch((error) => console.error("[selection] post-commit audit failed", error));
    }
    return applied;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The selected offer could not be applied." };
  }
}
