import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";
import { inventoryCoverage } from "../inventory/coverage";
import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { canonicalKeyForItem, originalDemandIdentity } from "../sourcing/consolidation";
import { procurementReadiness } from "../workflow/procurementReadiness";
import { readBodyCatalogueIdentity } from "../sourcing/bodyCatalogueIdentity";
import { readCurrentRfqRequirements } from "./rfqCustomerTerms";
import { queuedRfqRequirementsMatch, readFrozenRfqRequirements, rfqRequirementLines, type RfqRequirement } from "./rfqRequirements";

/** Stable ordering makes the frozen allocation membership part of each quantity. */
type Allocation = { id: string; demandId: string; enquiryId: string; enquiryItemId: string; before: number; after: number };
type AmendmentLine = {
  id: string; lineNo: number; lineRef: string; canonicalKey: string; description: string; unit: string;
  before: number; quantity: number; allocations: Allocation[];
};
const equalQty = (a: number, b: number) => Math.abs(a - b) <= 8 * Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
const validQty = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const total = (values: number[]) => Number(values.reduce((sum, n) => sum + n, 0).toPrecision(15));

const exactSpecValue = (value: unknown): unknown => Array.isArray(value) ? value.map(exactSpecValue)
  : typeof value === "string" ? originalDemandIdentity(value) : value ?? null;

export async function currentCompanyAmendmentLines(organizationId: string, batchId: string, ids?: string[], client: Prisma.TransactionClient = db): Promise<AmendmentLine[]> {
  // A batch flag is not a provider receipt. Never amend a queued, ambiguous or mismatched
  // initial RFQ, or a line that no longer maps to its original customer demands.
  const batch = await client.sourcingBatch.findFirst({ where: { id: batchId, organizationId, status: { in: ["SENT", "RESPONDING"] } },
    select: { operationKey: true, supplierEmail: true, correlationToken: true } });
  if (!batch) return [];
  const initial = await client.sourcingMessage.findFirst({ where: { organizationId, batchId, kind: "RFQ_INITIAL", status: "SENT",
    operationKey: batch.operationKey, recipient: batch.supplierEmail }, select: {
      outboundMessageId: true, decisionJson: true, body: true, subject: true, providerMessageId: true,
    } });
  if (!initial?.outboundMessageId || !initial.subject?.includes("[ARGUS-RFQ:" + batch.correlationToken + "]")) return [];
  const accepted = await client.outboundMessage.findFirst({ where: { organizationId, id: initial.outboundMessageId, status: "SENT",
    operationKey: batch.operationKey, recipient: batch.supplierEmail }, select: { body: true, subject: true, providerMessageId: true } });
  if (!accepted || accepted.body !== initial.body || accepted.subject !== initial.subject || accepted.providerMessageId !== initial.providerMessageId) return [];
  const source = parseJson<Record<string, unknown>>(initial.decisionJson, {});
  if (!Array.isArray(source.lines)) return [];
  const initialLines = source.lines;
  const lines = await client.sourcingBatchLine.findMany({ where: { organizationId, batchId, ...(ids ? { id: { in: ids } } : {}),
    batch: { organizationId, status: { in: ["SENT", "RESPONDING"] } } },
    include: { allocations: { include: { demand: true }, orderBy: { id: "asc" } } },
    orderBy: [{ lineNo: "asc" }, { id: "asc" }] });
  if (lines.length && !queuedRfqRequirementsMatch(initial.body, null, await readCurrentRfqRequirements(client, organizationId,
    lines.flatMap(line => line.allocations.map(a => a.enquiryId))))) return [];
  const items = await client.enquiryItem.findMany({ where: {
    organizationId, id: { in: lines.flatMap(line => line.allocations.map(a => a.enquiryItemId)) }, retiredAt: null,
    enquiry: { organizationId, archivedAt: null, status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] } },
  }, select: { id: true, enquiryId: true, lineNo: true, description: true, quantity: true, unit: true, category: true, brand: true,
    size: true, material: true, grade: true, pressureRating: true, schedule: true, standard: true,
    industrialSpecJson: true, fastenerSpecJson: true, reviewStatus: true, retiredAt: true, missingFields: true, extractedJson: true,
    quantityFromStock: true, inventoryStatus: true, inventoryCheckedAt: true, stockIsStale: true, stockMatchStatus: true, matchedProductId: true,
    sourceRef: true, enquiry: { select: { currency: true, extractedJson: true } } } });
  const covered = await currentInventoryCoverage(items, client);
  const byItem = new Map(covered.map(item => [item.id, item]));
  const result: AmendmentLine[] = [];
  for (const line of lines) {
    const original = initialLines.filter(row => row?.lineNo === line.lineNo && row.lineRef === line.lineRef);
    if (original.length !== 1 || !Array.isArray(original[0].demandIds) ||
        JSON.stringify([...original[0].demandIds].sort()) !== JSON.stringify(line.allocations.map(a => a.demandId).sort())) continue;
    const frozenSpec = parseJson<Record<string, unknown>>(line.specsJson, {});
    const unit = procurementUnit(line.unit);
    if (!unit || !validQty(line.quantity) || !line.allocations.length) continue;
    const allocations: Allocation[] = [];
    for (const a of line.allocations) {
      const item = byItem.get(a.enquiryItemId), d = a.demand;
      if (!item || a.organizationId !== organizationId || d.organizationId !== organizationId || d.enquiryItemId !== item.id ||
          d.enquiryId !== item.enquiryId || a.enquiryId !== item.enquiryId || !["BATCHED", "QUOTED"].includes(d.status) ||
          !procurementReadiness(item).canRequest || item.quantity !== d.quantity || !validQty(d.toSource) || !validQty(a.quantity) ||
          procurementUnit(item.unit) !== unit || procurementUnit(a.unit) !== unit || procurementUnit(d.unit) !== unit ||
          originalDemandIdentity(item.description) !== originalDemandIdentity(line.description)) break;
      const { key, spec } = canonicalKeyForItem({ ...item, verifiedBodyCatalogueIdentity: readBodyCatalogueIdentity(item, item.enquiry.extractedJson) }, { commercialContext: "currency:" + (item.enquiry.currency ?? "AED") });
      if (key !== line.canonicalKey || !Object.entries(spec).every(([field, value]) => {
        // These two are collection-level fields, not product variants. Keep punctuation in every other identifier:
        // canonical lookup keys deliberately collapse punctuation, but an amendment must preserve the exact quoted variant.
        if (field === "deliveryLocation" || field === "deliveryDeadline") return true;
        return JSON.stringify(exactSpecValue(value)) === JSON.stringify(exactSpecValue(frozenSpec[field]));
      })) break;
      // Re-evaluate physical stock and reservations, rather than trusting discovery cached before a buyer edit.
      const { toSource, status } = inventoryCoverage(item);
      if (status === "CLARIFY" || (status === "UNCHECKED" && (d.stockQty > 0 || item.quantityFromStock > 0))) break;
      if (!validQty(toSource) || !equalQty(toSource, d.toSource)) break;
      allocations.push({ id: a.id, demandId: d.id, enquiryId: item.enquiryId, enquiryItemId: item.id, before: a.quantity, after: toSource });
    }
    if (allocations.length !== line.allocations.length || !equalQty(total(allocations.map(a => a.before)), line.quantity)) continue;
    const quantity = total(allocations.map(a => a.after));
    if (equalQty(quantity, line.quantity)) continue;
    result.push({ id: line.id, lineNo: line.lineNo, lineRef: line.lineRef, canonicalKey: line.canonicalKey, description: line.description,
      unit: line.unit, before: line.quantity, quantity, allocations });
  }
  return result;
}

export function companyAmendmentBody(lines: AmendmentLine[], buyerRequirements: readonly RfqRequirement[] = []): string {
  return ["Dear Supplier,", "", "Please note the updated required quantities below for our RFQ. All other terms and references remain unchanged.", "",
    ...lines.map(line => `Line ${line.lineNo} (${line.lineRef}) | ${line.description} | Updated Qty ${line.quantity} ${line.unit}${line.quantity === 0 ? " (withdrawn; do not quote)" : ""}`),
    "", ...rfqRequirementLines(buyerRequirements), "Please quote against the updated quantity and keep the reference in the subject.", "", "Regards,", "Procurement"].join("\n");
}

export async function readCompanyAmendmentSnapshot(organizationId: string, batchId: string, decision: Record<string, unknown>, body: string) {
  const frozen = decision.companyAmendmentV1;
  if (!Array.isArray(frozen) || !frozen.length || frozen.some(line => typeof line?.id !== "string")) return null;
  const lines = await currentCompanyAmendmentLines(organizationId, batchId, frozen.map(line => line.id));
  const requirements = readFrozenRfqRequirements(decision.buyerRequirements);
  if (requirements === null || JSON.stringify(frozen) !== JSON.stringify(lines) || companyAmendmentBody(lines, requirements) !== body ||
      JSON.stringify(decision.amendedAllocationIds) !== JSON.stringify(lines.flatMap(line => line.allocations.map(a => a.id)))) return null;
  return lines.map(({ lineNo, lineRef, description, quantity, unit }) => ({ lineNo, lineRef, description, quantity, unit }));
}

/** Called only with a confirmed SENT receipt. Never derive accepted quantities from current demand:
 * a buyer may have edited their enquiry while the provider was processing this message. */
export async function applyAcceptedCompanyAmendment(tx: Prisma.TransactionClient, message: { id: string; organizationId: string; batchId: string | null; kind: string }) {
  const { organizationId, batchId } = message;
  if (!batchId || message.kind !== "RFQ_AMENDMENT") return false;
  await tx.$queryRaw`SELECT id FROM "SourcingBatch" WHERE id=${batchId} AND "organizationId"=${organizationId} FOR UPDATE`;
  const receipt = await tx.sourcingMessage.findFirst({ where: { id: message.id, organizationId, batchId, kind: "RFQ_AMENDMENT", status: "SENT" } });
  if (!receipt) return false; // A queued or uncertain send is not an acceptance.
  const decision = parseJson<Record<string, unknown>>(receipt.decisionJson, {});
  const hold = async () => {
    if (decision.companyAmendmentProjectionHold !== true) {
      const reason = "Sent amendment cannot be reconciled to the exact prior quantities and receipt. No replacement will be sent automatically.";
      await tx.sourcingMessage.update({ where: { id: receipt.id }, data: { error: reason,
        decisionJson: stringifyJson({ ...decision, companyAmendmentProjectionHold: true }) } });
      await tx.sourcingEvent.create({ data: { organizationId, enquiryId: receipt.enquiryId, type: "company.amendment_reconciliation_hold",
        payloadJson: stringifyJson({ messageId: receipt.id, batchId, reason }) } });
    }
    return false;
  };
  if (!receipt.outboundMessageId) return hold();
  const ledger = await tx.outboundMessage.findFirst({ where: { id: receipt.outboundMessageId, organizationId, operationKey: receipt.operationKey, status: "SENT" } });
  if (!ledger || ledger.body !== receipt.body || ledger.subject !== receipt.subject || ledger.recipient !== receipt.recipient ||
      ledger.providerMessageId !== receipt.providerMessageId) return hold();
  if (decision.companyAmendmentApplied === true) return true;
  const frozen = decision.companyAmendmentV1;
  if (!Array.isArray(frozen) || !frozen.length || frozen.some(row => typeof row?.id !== "string" ||
    !validQty(row.before) || !validQty(row.quantity) || !Array.isArray(row.allocations) || !row.allocations.length ||
    row.allocations.some((a: Allocation) => typeof a?.id !== "string" || !validQty(a.before) || !validQty(a.after)))) return hold();
  const plan = frozen as AmendmentLine[];
  const requirements = readFrozenRfqRequirements(decision.buyerRequirements);
  if (requirements === null || companyAmendmentBody(plan, requirements) !== receipt.body ||
      new Set(plan.map(row => row.id)).size !== plan.length) return hold();
  // Lock is common to planners/finalizers. Validate the whole transition before writing any part.
  const lines = await tx.sourcingBatchLine.findMany({ where: { organizationId, batchId, id: { in: plan.map(row => row.id) } },
    include: { allocations: { orderBy: { id: "asc" } } } });
  const byId = new Map(lines.map(line => [line.id, line]));
  for (const row of plan) {
    const line = byId.get(row.id);
    if (!line || line.quantity !== row.before || line.lineRef !== row.lineRef || line.lineNo !== row.lineNo || line.description !== row.description ||
        line.canonicalKey !== row.canonicalKey || line.unit !== row.unit || row.allocations.length !== line.allocations.length ||
        !equalQty(total(row.allocations.map(a => a.after)), row.quantity) ||
        row.allocations.some((a,i) => {
          const cur = line.allocations[i];
          return cur.id !== a.id || cur.organizationId !== organizationId || cur.demandId !== a.demandId ||
            cur.enquiryId !== a.enquiryId || cur.enquiryItemId !== a.enquiryItemId || cur.quantity !== a.before || procurementUnit(cur.unit) !== procurementUnit(row.unit);
        })) return hold();
  }
  for (const row of plan) {
    await tx.sourcingBatchLine.update({ where: { id: row.id }, data: { quantity: row.quantity } });
    for (const a of row.allocations.filter(a => a.after !== a.before)) {
      await tx.sourcingBatchLineAllocation.update({ where: { id: a.id }, data: { quantity: a.after } });
    }
  }
  await tx.sourcingMessage.update({ where: { id: receipt.id }, data: { error: null, decisionJson: stringifyJson({ ...decision, companyAmendmentProjectionHold: false, companyAmendmentApplied: true }) } });
  return true;
}
