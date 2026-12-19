import { db } from "../db";
import { parseJson } from "../json";
import type { DemandForMerge } from "../sourcing/consolidation";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { compareSupplierSpecificationRoles, normalizeIndustrialSearchEvidence } from "../sourcing/queries";
import { procurementReadiness } from "../workflow/procurementReadiness";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress, type OutreachCandidate } from "./outreachShortlist";

export type RoundContact = OutreachCandidate & { name: string; proofItemId: string; evidenceIds: string[] };
type Details = {
  capabilityText?: string; sourceUrl?: string; observedProductPage?: boolean; compoundConfirmed?: boolean;
  contactProvenance?: Parameters<typeof hasOfficialOutreachContact>[0]["contact"];
};

function specCount(item: DemandForMerge["spec"], capability: string) {
  const tokens = (s: string) => " " + normalizeIndustrialSearchEvidence(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
  const text = tokens(capability);
  const matches = (s?: string | null) => Boolean(s && tokens(s).trim() && text.includes(tokens(s)));
  return Number(matches(item.material) || compareSupplierSpecificationRoles(item, {}, capability).materialEvidenceConfirmed) +
    [item.grade, item.size, item.standard, item.pressureRating].filter(matches).length;
}

const normalized = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export function roundSourceIdentity(spec: DemandForMerge["spec"]): string {
  // Delivery dates/locations are collection terms rather than technical identity.
  // Retain the punctuation of all specifications and include unrecognised fields.
  return JSON.stringify(Object.entries(spec)
    .filter(([k]) => k !== "deliveryLocation" && k !== "deliveryDeadline")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, value]) => [k, typeof value === "string" ? normalized(value) : value]));
}

const key = (...parts: string[]) => JSON.stringify(parts);

/** Read shortlists through the same qualified evidence classes as individual enquiry planning.
 * The discovery snapshot binds the recipient. A new primary address, including a former
 * secondary address, must be independently rediscovered; it is not a fallback. */
export async function loadRoundContacts(organizationId: string, demands: DemandForMerge[], now: Date) {
  const itemIds = demands.map(d => d.enquiryItemId);
  const [snapshots, evidence, excludedRows, items] = await Promise.all([
    db.sourcingDiscoveryLine.findMany({ where: { organizationId, enquiryItemId: { in: itemIds }, status: "DONE" },
      select: { enquiryId: true, enquiryItemId: true, resultJson: true } }),
    db.sourcingCandidateEvidence.findMany({ where: { organizationId, enquiryItemId: { in: itemIds }, qualified: true, supplierId: { not: null } },
      select: { id: true, enquiryId: true, enquiryItemId: true, supplierId: true, source: true, createdAt: true, evidenceJson: true } }),
    db.excludedContact.findMany({ where: { organizationId }, select: { identifier: true } }),
    db.enquiryItem.findMany({ where: { organizationId, id: { in: itemIds }, enquiry: { archivedAt: null, status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] } } },
      select: { id: true, enquiryId: true, description: true, category: true, quantity: true, unit: true, missingFields: true, reviewStatus: true,
        retiredAt: true, extractedJson: true, fastenerSpecJson: true, industrialSpecJson: true, specConfirmedAt: true } }),
  ]);
  const excluded = new Set(excludedRows.map(r => normalized(r.identifier)));
  const excludedSuppliers = new Set<string>();
  const snapshot = new Map(snapshots.map(row => [key(row.enquiryId, row.enquiryItemId), parseJson<{ action?: string; qualified?: Record<string, unknown>[] }>(row.resultJson, {})]));
  const activeItems = new Set(items.filter(i => procurementReadiness(i).canRequest).map(i => key(i.enquiryId, i.id)));
  const evidenceByPair = new Map<string, typeof evidence>();
  for (const e of evidence) {
    if (!e.supplierId) continue;
    const k = key(e.enquiryId, e.enquiryItemId, e.supplierId);
    const rows = evidenceByPair.get(k) ?? [];
    rows.push(e);
    evidenceByPair.set(k, rows);
  }
  const supplierIds = [...new Set(evidence.flatMap(e => e.supplierId ? [e.supplierId] : []))];
  const priorIds = [...new Set(evidence.flatMap(e => e.source === "PRIOR_QUOTE" && e.supplierId ? [e.supplierId] : []))];
  const [suppliers, quotes] = await Promise.all([
    db.supplier.findMany({ where: { organizationId, id: { in: supplierIds } },
      select: { id: true, name: true, email: true, notes: true, website: true, domain: true, status: true, identityStatus: true,
        isDemo: true, doNotContact: true, bouncedAt: true, contacts: { select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] } } }),
    db.supplierQuoteItem.findMany({ where: { organizationId, unitPrice: { gt: 0 }, quote: { status: "RESPONDED", supplierId: { in: priorIds } } },
      select: { description: true, quote: { select: { enquiryId: true, supplierId: true } } } }),
  ]);
  const supplierById = new Map(suppliers.map(s => [s.id, s]));
  const byDemand = new Map<string, RoundContact[]>();
  const readyDemandIds = new Set<string>();
  for (const demand of demands) {
    const current = key(demand.enquiryId, demand.enquiryItemId);
    const found = snapshot.get(current);
    if (!activeItems.has(current) || found?.action !== "DISCOVER" || !Array.isArray(found.qualified)) continue;
    readyDemandIds.add(demand.id);
    const ranked: RoundContact[] = [];
    for (const entry of found.qualified) {
      if (!entry || typeof entry.supplierId !== "string") continue;
      const s = supplierById.get(entry.supplierId);
      const email = normalizeOutreachEmail(entry.supplierEmail);
      if (!s) continue;
      if (!email || email !== supplierOutreachAddress(s.email, s.contacts) || !["ACTIVE", "UNVERIFIED"].includes(s.status) ||
          s.isDemo || s.doNotContact || s.bouncedAt || /sample|test only|do not use/i.test(s.name + " " + (s.notes ?? "")) ||
          [s.email, ...s.contacts.map(c => c.email)].some(a => a && excluded.has(normalized(a)))) {
        excludedSuppliers.add(s.id); continue;
      }
      const verifiedIdentity = s.identityStatus === "VERIFIED";
      const vetted = [];
      for (const record of evidenceByPair.get(key(demand.enquiryId, demand.enquiryItemId, s.id)) ?? []) {
        const proof = parseJson<Details>(record.evidenceJson, {});
        if (typeof proof?.capabilityText !== "string" || !proof.capabilityText.trim()) continue;
        // A prior qualified row alone cannot revive a source omitted by the latest discovery.
        if (!Array.isArray(entry.sources) || !entry.sources.includes(record.source)) continue;
        const ownedCatalog = record.source === "INTERNAL_CATALOG";
        const prior = record.source === "PRIOR_QUOTE" && quotes.some(q => q.quote.supplierId === s.id &&
          q.quote.enquiryId !== demand.enquiryId && normalized(q.description) === normalized(proof.capabilityText!));
        const age = now.getTime() - record.createdAt.getTime();
        const officialSite = record.source === "SEARCH" && proof.observedProductPage === true && age >= 0 && age < 48 * 3600000 &&
          supplierSourcePurpose(proof.sourceUrl, proof.capabilityText) === "OTHER" &&
          hasOfficialOutreachContact({ supplierWebsite: s.website, supplierDomain: s.domain, email, capabilityUrl: proof.sourceUrl, contact: proof.contactProvenance });
        if (ownedCatalog || prior || officialSite || (verifiedIdentity && record.source === "MANUAL_EVIDENCE")) {
          vetted.push({ id: record.id, ownedCatalog, prior, officialSite, specific: proof.compoundConfirmed === true, specs: specCount(demand.spec, proof.capabilityText) });
        }
      }
      if (!vetted.length) continue;
      ranked.push({ supplierId: s.id, name: s.name, email, proofItemId: demand.enquiryItemId, evidenceIds: vetted.map(v => v.id).sort(), verifiedIdentity, specificCapability: vetted.some(v => v.specific),
        confirmedSpecCount: Math.max(...vetted.map(v => v.specs)), ownedCatalog: vetted.some(v => v.ownedCatalog),
        officialSite: vetted.some(v => v.officialSite), respondedToComparableRfq: vetted.some(v => v.prior),
        relevanceScore: typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : 0 });
    }
    byDemand.set(demand.id, ranked);
  }
  return { byDemand, readyDemandIds, excludedSuppliers };
}
