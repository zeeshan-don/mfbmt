import {anchorCapabilityMismatch} from "../sourcing/anchorCapability";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson } from "../json";
import { canonicalDemandKey, normalizeDemandSpec, originalDemandIdentity, type DemandForMerge } from "../sourcing/consolidation";
import { readBodyCatalogueIdentity, bodyCatalogueCapabilityMatches } from "../sourcing/bodyCatalogueIdentity";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { compareSupplierSpecificationRoles, normalizeIndustrialSearchEvidence } from "../sourcing/queries";
import { consolidatedRfqSupplierIsEligible } from "./supplierDispatchSafety";
import { procurementReadiness } from "../workflow/procurementReadiness";
import { requisitionGasketDiscoveryHeld } from "../intake/requisitionGasketHold";
import { currentGasketRfqOptions, currentGasketRfqMembers, canUseExactGasketRfqLine } from "./gasketRfqRouting";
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
    .filter(([k, v]) => v !== undefined && k !== "deliveryLocation" && k !== "deliveryDeadline")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, value]) => [k, typeof value === "string" ? normalized(value) : value]));
}

const key = (...parts: string[]) => JSON.stringify(parts);

/** Read shortlists through the same qualified evidence classes as individual enquiry planning.
 * The discovery snapshot binds the recipient. A new primary address, including a former
 * secondary address, must be independently rediscovered; it is not a fallback. */
export async function loadRoundContacts(organizationId: string, demands: DemandForMerge[], now: Date, client: Prisma.TransactionClient = db, pinnedEvidenceIds?: string[]) {
  const itemIds = demands.map(d => d.enquiryItemId);
  const [snapshots, evidence, excludedRows, items] = await Promise.all([
    client.sourcingDiscoveryLine.findMany({ where: { organizationId, enquiryItemId: { in: itemIds }, status: "DONE" },
      select: { enquiryId: true, enquiryItemId: true, resultJson: true } }),
    client.sourcingCandidateEvidence.findMany({ where: { organizationId, enquiryItemId: { in: itemIds }, qualified: true, supplierId: { not: null },
      ...(pinnedEvidenceIds ? { id: { in: pinnedEvidenceIds } } : {}) },
      select: { id: true, enquiryId: true, enquiryItemId: true, supplierId: true, source: true, createdAt: true, evidenceJson: true } }),
    client.excludedContact.findMany({ where: { organizationId }, select: { identifier: true } }),
    client.enquiryItem.findMany({ where: { organizationId, id: { in: itemIds }, enquiry: { archivedAt: null, status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] } } },
      select: { id: true, enquiryId: true, lineNo:true, description: true, category: true, quantity: true, unit: true, missingFields: true, reviewStatus: true, sourceRef: true,
        enquiry: { select: { extractedJson: true } },
        retiredAt: true, extractedJson: true, fastenerSpecJson: true, industrialSpecJson: true, specConfirmedAt: true } }),
  ]);
  const excluded = new Set(excludedRows.map(r => normalized(r.identifier)));
  const excludedSuppliers = new Set<string>();
  const snapshot = new Map(snapshots.map(row => [key(row.enquiryId, row.enquiryItemId), parseJson<{ action?: string; qualified?: Record<string, unknown>[] }>(row.resultJson, {})]));
  const active = items.filter(i => procurementReadiness(i).canRequest);
  const activeItems = new Set(active.map(i => key(i.enquiryId, i.id)));
  const descriptions = new Map(active.map(i => [key(i.enquiryId,i.id),i.description]));
  const bodyCatalogueByItem = new Map(active.map(i=>[key(i.enquiryId, i.id), readBodyCatalogueIdentity(i, i.enquiry.extractedJson)]));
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
    client.supplier.findMany({ where: { organizationId, id: { in: supplierIds } },
      select: { id: true, name: true, email: true, notes: true, website: true, domain: true, status: true, identityStatus: true,
        isDemo: true, doNotContact: true, bouncedAt: true, contacts: { where: { organizationId }, select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] } } }),
    client.supplierQuoteItem.findMany({ where: { organizationId, unitPrice: { gt: 0 }, quote: { status: "RESPONDED", supplierId: { in: priorIds } } },
      select: { description: true, quote: { select: { enquiryId: true, supplierId: true } } } }),
  ]);
  const supplierById = new Map(suppliers.map(s => [s.id, s]));
  const actualItems=new Map(items.map(i=>[key(i.enquiryId,i.id),i]));
  const byDemand = new Map<string, RoundContact[]>();
  const readyDemandIds = new Set<string>();
  for (const demand of demands) {
    const current = key(demand.enquiryId, demand.enquiryItemId);
    const actual=actualItems.get(current);
    if(actual&&requisitionGasketDiscoveryHeld(actual)){
      const options=await currentGasketRfqOptions(client,{organizationId,line:actual,now,pinnedEvidenceIds});
      const ranked:RoundContact[]=[];
      for(const choice of options){
        const s=supplierById.get(choice.supplierId);
        if(!s||s.status!=="ACTIVE"||s.isDemo||s.doNotContact||s.bouncedAt||
            /sample|test only|do not use/i.test(s.name+" "+(s.notes??""))||
            [s.email,...s.contacts.map(c=>c.email)].some(a=>a&&excluded.has(normalized(a))))continue;
        ranked.push({supplierId:s.id,name:s.name,email:choice.email,proofItemId:actual.id,evidenceIds:choice.evidenceIds,
          verifiedIdentity:s.identityStatus==="VERIFIED",specificCapability:true,confirmedSpecCount:14,ownedCatalog:false,
          officialSite:true,respondedToComparableRfq:false,relevanceScore:0});
      }
      if(ranked.length){readyDemandIds.add(demand.id);byDemand.set(demand.id,ranked);}
      continue;
    }
    const found = snapshot.get(current);
    if (!activeItems.has(current) || found?.action !== "DISCOVER" || !Array.isArray(found.qualified)) continue;
    const catalogue = bodyCatalogueByItem.get(current);
    if (catalogue && (!catalogue.makers.length || normalized(demand.spec.manufacturer ?? "")!==normalized(catalogue.makerLabel) ||
        normalized(demand.spec.partNumber ?? "")!==normalized(catalogue.partNumber))) continue;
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
        if (typeof proof?.capabilityText !== "string" || !proof.capabilityText.trim() ||
            anchorCapabilityMismatch(descriptions.get(current) ?? "",proof.capabilityText) ||
            (catalogue && !bodyCatalogueCapabilityMatches(catalogue, proof.capabilityText))) continue;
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

type BatchProofRequest = { batchId: string; organizationId: string; recipient: string; kind: string; decisionJson: string };
type FrozenProof = { supplierId: string; email: string; enquiryItemId: string; evidenceIds: string[] };
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
function readFrozenProof(value: unknown): FrozenProof | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Partial<FrozenProof>;
  if (!isId(p.supplierId) || !isId(p.enquiryItemId) || !isId(p.email) ||
      !Array.isArray(p.evidenceIds) || !p.evidenceIds.length || !p.evidenceIds.every(isId) ||
      new Set(p.evidenceIds).size !== p.evidenceIds.length) return null;
  return p as FrozenProof;
}

type RoundRecipientRequest = Pick<BatchProofRequest, "batchId" | "organizationId" | "recipient">;
type FrozenRoundRecipient = { supplierId: string; supplierEmail: string; status: string };

export async function currentFrozenRoundRecipient(client: Prisma.TransactionClient, request: RoundRecipientRequest, known?: FrozenRoundRecipient): Promise<boolean> {
  const { batchId, organizationId } = request;
  const batch = known ?? await client.sourcingBatch.findFirst({ where: { id: batchId, organizationId },
    select: { supplierId: true, supplierEmail: true, status: true } });
  if (!batch) return false;
  const [supplier, excluded] = await Promise.all([
    client.supplier.findFirst({ where: { organizationId, id: batch.supplierId }, select: {
      email: true, doNotContact: true, status: true, isDemo: true, bouncedAt: true,
      contacts: { where: { organizationId }, select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] },
    } }),
    client.excludedContact.findMany({ where: { organizationId }, select: { identifier: true } }),
  ]);
  return consolidatedRfqSupplierIsEligible({ queuedRecipient: request.recipient, pinnedBatchRecipient: batch.supplierEmail,
    batchStatus: batch.status, supplier, excluded: excluded.map(e => e.identifier), requireCanonical: true });
}

const sameQty = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a - b) <= 8 * Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));

/** A queued company RFQ can outlive its original spec evidence or exact recipient.
 * Re-vet inside the linked claim transaction, and never substitute proof from
 * another supplier, another source item, an unpinned evidence row, or old address. */
export async function currentFrozenRoundProof(client: Prisma.TransactionClient, request: BatchProofRequest, now: Date): Promise<boolean> {
  const { batchId, organizationId } = request;
  const decision = parseJson<Record<string, unknown> | null>(request.decisionJson, null);
  if (!decision) return false;
  const isAmendment = request.kind === "RFQ_AMENDMENT";
  const references = isAmendment ? decision.companyAmendmentV1 : decision.lines;
  if (!Array.isArray(references) || !references.length ||
      references.some(ref => !ref || !Number.isInteger(ref.lineNo) || !isId(ref.lineRef) ||
        (isAmendment ? !isId(ref.id) : !Array.isArray(ref.demandIds) || !ref.demandIds.length || !ref.demandIds.every(isId))) ||
      new Set(references.map(ref => ref.lineNo)).size !== references.length) return false;
  const batch = await client.sourcingBatch.findFirst({
    where: { id: batchId, organizationId },
    select: { supplierId: true, supplierEmail: true, status: true, lines: {
      where: { organizationId, ...(isAmendment ? { id: { in: references.map(ref => ref.id) } } : {}) },
      select: { id: true, lineNo: true, lineRef: true, canonicalKey: true, specsJson: true, description: true, quantity: true, unit: true, allocations: {
        orderBy: { demandId: "asc" },
        select: { organizationId: true, enquiryId: true, enquiryItemId: true, demandId: true, quantity: true, unit: true,
          demand: { select: { enquiryId: true, enquiryItemId: true, organizationId: true, toSource: true } } },
      } },
    } },
  });
  const email = normalizeOutreachEmail(request.recipient);
  if (!batch || !email || batch.lines.length !== references.length) return false;
  const byNo = new Map(references.map(ref => [ref.lineNo, ref]));
  const proofSources: { proof: FrozenProof; source: DemandForMerge }[] = [];
  const allocationItemIds = [...new Set(batch.lines.flatMap(line => line.allocations.map(a => a.enquiryItemId)))];
  const [items, eligibleRecipient] = await Promise.all([
    client.enquiryItem.findMany({ where: { organizationId, id: { in: allocationItemIds },
      enquiry: { organizationId, archivedAt: null, status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] } } },
      select: { id: true, enquiryId: true, description: true, quantity: true, unit: true, category: true, brand: true, size: true,
        material: true, grade: true, pressureRating: true, schedule: true, standard: true, industrialSpecJson: true, fastenerSpecJson: true,
        retiredAt: true, reviewStatus: true, missingFields: true, extractedJson: true, specConfirmedAt: true,
        sourceRef: true, enquiry: { select: { currency: true, extractedJson: true } } } }),
    currentFrozenRoundRecipient(client, request, batch),
  ]);
  if (!eligibleRecipient) return false;
  const exactMembers=await currentGasketRfqMembers(client,{organizationId,supplierId:batch.supplierId,recipient:request.recipient,
    lines:batch.lines.map(line=>({lineNo:line.lineNo,enquiryItemIds:line.allocations.map(a=>a.enquiryItemId)})),
    frozen:decision?.gasketRfq,now});
  if(!exactMembers)return false;
  const byItem = new Map(items.map(item => [item.id, item]));
  for (const line of batch.lines) {
    const ref = byNo.get(line.lineNo);
    const demandIdSet = new Set(line.allocations.map(a => a.demandId));
    if (!ref || ref.lineRef !== line.lineRef || (isAmendment ? ref.id !== line.id :
      ref.demandIds.length !== demandIdSet.size || new Set(ref.demandIds).size !== demandIdSet.size ||
        ref.demandIds.some((id: string) => !demandIdSet.has(id)))) return false;
    const frozen = parseJson<(DemandForMerge["spec"] & { outreachProof?: unknown; summary?: string }) | null>(line.specsJson, null);
    if (!frozen || typeof frozen.description !== "string" || typeof frozen.unit !== "string" || !Array.isArray(frozen.certifications)) return false;
    const { outreachProof, summary: _summary, ...frozenSpec } = frozen;
    const proof = readFrozenProof(outreachProof);
    if (!proof || proof.email !== email) return false;
    if (!isAmendment && (!(line.quantity > 0) || line.allocations.some(a => !(a.quantity > 0) || !sameQty(a.quantity, a.demand.toSource)) ||
        !sameQty(line.quantity, line.allocations.reduce((qty, a) => qty + a.quantity, 0)))) return false;
    const identity = roundSourceIdentity(frozenSpec);
    let source: DemandForMerge | undefined;
    for (const a of line.allocations) {
      const item = byItem.get(a.enquiryItemId);
      if (!item || a.organizationId !== organizationId || a.demand.organizationId !== organizationId ||
          a.enquiryId !== item.enquiryId || a.demand.enquiryId !== item.enquiryId || a.demand.enquiryItemId !== item.id ||
          !canUseExactGasketRfqLine(item,exactMembers) || originalDemandIdentity(item.description) !== originalDemandIdentity(line.description)) return false;
      const spec = normalizeDemandSpec({ ...item, verifiedBodyCatalogueIdentity:readBodyCatalogueIdentity(item,item.enquiry.extractedJson) }, { commercialContext: "currency:" + (item.enquiry.currency ?? "AED") });
      if (roundSourceIdentity(spec) !== identity || canonicalDemandKey(spec) !== line.canonicalKey || spec.unit !== line.unit || a.unit !== line.unit) return false;
      if (item.id === proof.enquiryItemId) source = { id: line.id, enquiryId: a.enquiryId, enquiryItemId: item.id,
        description: item.description, quantity: a.quantity, unit: a.unit, spec };
    }
    if (!source) return false;
    proofSources.push({ proof, source });
  }
  const current = await loadRoundContacts(organizationId, proofSources.map(p => p.source), now, client,
    [...new Set(proofSources.flatMap(p => p.proof.evidenceIds))]);
  return proofSources.every(({ proof, source }) => current.byDemand.get(source.id)?.some(c =>
    c.supplierId === proof.supplierId && c.email === proof.email && c.evidenceIds.some(id => proof.evidenceIds.includes(id))));
}
