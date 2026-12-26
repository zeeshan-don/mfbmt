import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { knownManufacturerLabels, mandatoryLineManufacturer, supplierCoversManufacturer } from "./manufacturerEligibility";
import { commercialProposalBlock, procurementOfferIds } from "../commercial/proposalDispatchEvidence";
import { readBodyCatalogueIdentity } from "../sourcing/bodyCatalogueIdentity";
import { readCompanyAmendmentSnapshot } from "./company-amendment-snapshot";
import { companyRfqLineHolds } from "./companyRfqLineFence";
import { ordinaryNoContactDescription,readOrdinaryNoContact } from "./ordinaryContactExhaustion";
import { normalizeDemandSpec, originalDemandIdentity } from "../sourcing/consolidation";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { explicitFastenerSellerEvidence } from "./optionSourcingBasis";
import { compareSupplierSpecificationRoles, normalizeIndustrialSearchEvidence } from "../sourcing/queries";
import { compareOutreachCandidates, hasOfficialOutreachContact, normalizeOutreachEmail, shortlistOutreach, supplierOutreachAddress, type OutreachCandidate, type PriorOutreachSlot } from "./outreachShortlist";
import { rfqLineDescription } from "./rfqSpecs";
import { SOURCE_FIRST_BASIS,sourceFirstSourcingIntent,sourceFirstPlanCoverage,sourceExactCommercialQuantity } from "../procurement/sourceFirstCoverage";
import { ordinaryQuantityValue } from "../procurement/ordinaryQuantity";
import { formatSupplierRfq, provisionalFastenerQuoteFields, type ProvisionalFastenerField } from "./supplierRfq";
import { currentPublicRfqCity, currentCustomerQuoteCurrency, currentCustomerRfqRequirements, readCurrentRfqRequirements, queuedRfqCurrencies, queuedRfqCurrencyIsSupported, rfqCustomerTermSourceSelect } from "./rfqCustomerTerms";
import { queuedRfqRequirementsMatch } from "./rfqRequirements";
import { currentGasketRfqSnapshots } from "./gasketRfqGuard";
import { gasketRfqPayloadMatches } from "./gasketRfqPresentation";
import { requisitionGasketDiscoveryHeld, requisitionGasketHandoffHold } from "../intake/requisitionGasketHold";
import { currentGasketRfqOptions, currentGasketRfqMembers, canUseExactGasketRfqLine } from "./gasketRfqRouting";
import { consolidatedRfqSupplierIsEligible, verifiedSupplierDispatchAttachments } from "./supplierDispatchSafety";
import type { RfqPresentation } from "./rfqPresentation";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { db, rawDb } from "../db";
import { requireTenantId } from "../tenant";
import {trialRoute,stageSubject} from "../email/controlledMailTrial";
import { refreshSalesOrderStatus } from "../orders/state";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "./clock";
import { deliverThroughTransport, type TransportAttachment } from "./transport";
import {
  cancelIneligibleCompanyRfqBeforeClaim, cancelLinkedRfqBeforeClaim, claimLinkedRfqDispatch, finalizeLinkedRfqDispatch, isRfqDispatchKind,
  reconcileLinkedRfqAfterOperatorCheck, recoverLinkedRfqDispatch, requeueLinkedRfqAfterOwnerRetry,
  rfqDispatchRecoveryCandidates,
} from "./rfqDispatchLedger";
import { isOutlookDailyQuotaRejection, OUTLOOK_DAILY_QUOTA_ERROR_PATTERN } from "../email/outlookSendError";
import { mailboxAddressForRole, mailboxRoleForOutboundKind, mailboxSenderForRole } from "../email/mailboxes";
import {
  outreachPermission,
  isCompanyRoundMode,
  followUpPermission,
  negotiationPermission,
  customerQuotingPermission,
  purchasingPermission,
  isOwnerApprovalWorkflow,
  type PermissionDecision,
  type SourcingPolicyRecord,
} from "./policy";
import { evaluateWorkspaceDispatchMode, getWorkspaceAutomationConfig } from "../automation/workspaceControls";
import { readBuffer } from "../storage";
import {
  assertCommercialSendAllowed,
  quotationContentHash,
  purchaseOrderContentHash,
  invoiceContentHash,
} from "../commercial/approvalBinding";
import { buildQuotationPdfBuffer, buildPurchaseOrderPdfBuffer, buildInvoicePdfBuffer, storeDeterministicPdf, bufferHash } from "../pdf/documents";
import { recordPurchasePriceHistory } from "./priceMemory";
import { supervise } from "../supervisor";
import { governorEnabled } from "../ai/governor";
import { outboundGovernorDigest, verifyOutboundDraft, type OutboundGovernorInput, type DispatchReview } from "./outboundGovernor";

import { isRequestedOptionsCandidate, sourceBackedOptions, type RequestedOptions } from "../workflow/sourceBackedOptions";

export type PlanSupplierEntry = {
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  vendorType: string;
  sources: string[];
  lines: Array<{ enquiryItemId: string; lineNo: number }>;
};

export type PlanLineEntry = {
  enquiryItemId: string;
  lineNo: number;
  description: string;
  quantity: number;
  unit: string;
  toSource: number;
  fromStock: number;
  supplierIds: string[];
  sourceVariant?: string;
  manufacturer?: string | null;
  provisionalQuoteFields?: ProvisionalFastenerField[];
  sourceFirstDemandDigest?: string;
};

export type PlanManufacturerGroup = {
  manufacturer: string;
  normalizedKey: string;
  enquiryItemIds: string[];
  lineNos: number[];
  supplierIds: string[];
};

export function lineManufacturer(item: { brand?: string | null; industrialSpecJson?: string | null }): string | null {
  const fromSpec = parseIndustrialSpecJson(item.industrialSpecJson)?.attributes.manufacturer?.trim();
  const fromBrand = item.brand?.trim();
  const raw = fromSpec || fromBrand || "";
  return raw ? raw : null;
}

export function groupLinesByManufacturer(
  lines: Array<{ enquiryItemId: string; lineNo: number; manufacturer?: string | null; supplierIds?: string[] }>,
): PlanManufacturerGroup[] {
  const groups = new Map<string, { manufacturer: string; enquiryItemIds: string[]; lineNos: number[]; supplierIds: Set<string> }>();
  for (const line of lines) {
    const label = line.manufacturer?.trim() || "UNSPECIFIED";
    const key = label.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim() || "UNSPECIFIED";
    let group = groups.get(key);
    if (!group) {
      group = { manufacturer: label, enquiryItemIds: [], lineNos: [], supplierIds: new Set<string>() };
      groups.set(key, group);
    }
    group.enquiryItemIds.push(line.enquiryItemId);
    group.lineNos.push(line.lineNo);
    for (const sid of line.supplierIds ?? []) group.supplierIds.add(sid);
  }
  return [...groups.entries()]
    .map(([normalizedKey, g]) => ({
      manufacturer: g.manufacturer,
      normalizedKey,
      enquiryItemIds: g.enquiryItemIds,
      lineNos: g.lineNos,
      supplierIds: [...g.supplierIds].sort(),
    }))
    .sort((a, b) => a.normalizedKey.localeCompare(b.normalizedKey));
}

export type PlanPayload = {
  version: number;
  policyVersion: number;
  createdAt: string;
  freezeAt: string | null;
  suppliers: PlanSupplierEntry[];
  lines: PlanLineEntry[];
  manufacturerGroups?: PlanManufacturerGroup[];
  uncovered: Array<{ enquiryItemId: string | null; lineNo: number | null; description?: string; reason: string; supplierOptions?: RequestedOptions }>;
  capBound: boolean;
  unprocessed: Array<{ enquiryItemId: string; lineNo: number; reason: string }>;
  duplicateContactGroups: Array<{ email: string; supplierIds: string[]; winnerId: string }>;
};

function loadPolicy(row: NonNullable<Awaited<ReturnType<typeof db.sourcingPolicy.findFirst>>>): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
}

export type ShortlistNativeEvidence={id:string;source:string;observed:number;digest:string;hasListedPrice:boolean;exactSpec:boolean};
export type ShortlistNativeCandidate=OutreachCandidate & {supplierName:string;vendorType:string;sources:string[];originSupplierId:string;evidence:ShortlistNativeEvidence[]};
type RankedSupplier=ShortlistNativeCandidate;
type ShortlistFilter={observe?:(lineId:string,limit:number,candidates:ShortlistNativeCandidate[])=>void;choices?:ReadonlyMap<string,readonly string[]>};
type CapabilityEvidence = {
  capabilityText?: string;
  compoundConfirmed?: boolean;
  sourceUrl?: string | null;
  observedProductPage?: boolean;
  contactProvenance?: Parameters<typeof hasOfficialOutreachContact>[0]["contact"];
};

function normalizedDescription(description: string): string {
  return description.trim().replace(/\s+/g, " ").toLowerCase();
}

function confirmedSpecifications(item: { material?: string | null; grade?: string | null; size?: string | null; standard?: string | null; pressureRating?: string | null }, capability: string): number {
  const tokens = (value: string) => " " + normalizeIndustrialSearchEvidence(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
  const offered = tokens(capability);
  const explicit = (value?: string | null) => Boolean(value && tokens(value).trim() && offered.includes(tokens(value)));
  const materialMatch = explicit(item.material) || compareSupplierSpecificationRoles(item, {}, capability).materialEvidenceConfirmed;
  return Number(materialMatch) + [item.grade, item.size, item.standard, item.pressureRating].filter(explicit).length;
}

export async function buildPlanPayload(enquiryId: string, client: Prisma.TransactionClient = db, shortlist?:ShortlistFilter): Promise<PlanPayload> {
  const policyRow = await client.sourcingPolicy.findFirst();
  if (!policyRow) throw new Error("Sourcing policy not found.");
  const policy = loadPolicy(policyRow);
  const now = sourcingNow();
  const enquiry = await client.enquiry.findUnique({
    where: { id: enquiryId },
    include: {
      items: { where: { retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] },
    },
  });
  if (!enquiry) throw new Error("Enquiry not found.");
  const cap = Math.max(1, Math.min(50, policy.maxItemsPerEnquiry));
  const [discoveryRows, evidenceRows, activeThreads, excludedRows, companyHolds] = await Promise.all([
    client.sourcingDiscoveryLine.findMany({ where: { enquiryId } }),
    client.sourcingCandidateEvidence.findMany({ where: { enquiryId, qualified: true, supplierId: { not: null } } }),
    client.supplierThread.findMany({ where: { enquiryId }, include: { lines: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    client.excludedContact.findMany({ select: { identifier: true } }),
    isCompanyRoundMode(policy) ? new Map<string, string>() : companyRfqLineHolds(client, enquiry.organizationId, enquiryId,
      enquiry.items.slice(0, cap).map((item) => item.id)),
  ]);
  const results = new Map(discoveryRows.map((row) => [row.enquiryItemId, parseJson<Record<string, unknown>>(row.resultJson, {})]));
  const evidenceFor = new Map<string, typeof evidenceRows>();
  for (const row of evidenceRows) {
    const key = [row.enquiryItemId, row.supplierId].join(":");
    const group = evidenceFor.get(key) ?? [];
    group.push(row);
    evidenceFor.set(key, group);
  }
  const suppliers = new Map<string, PlanSupplierEntry>();
  const lines: PlanLineEntry[] = [];
  const uncovered: PlanPayload["uncovered"] = [];
  const unprocessed: PlanPayload["unprocessed"] = [];
  const configuredContactLimit = parseJson<{ maxContactsPerLine?: number }>(policy.escalationJson ?? "{}", {}).maxContactsPerLine;
  for (const item of enquiry.items.slice(cap)) {
    const reason = `Organization hard cap of ${cap} lines per enquiry reached.`;
    unprocessed.push({ enquiryItemId: item.id, lineNo: item.lineNo, reason });
    uncovered.push({ enquiryItemId: item.id, lineNo: item.lineNo, description: item.description, reason: "Unprocessed: " + reason });
  }

  const gasketCandidates = new Map<string, Awaited<ReturnType<typeof currentGasketRfqOptions>>>();
  for(const item of enquiry.items.slice(0,cap)) {
    if(!requisitionGasketDiscoveryHeld(item))continue;
    gasketCandidates.set(item.id,await currentGasketRfqOptions(client,{organizationId:enquiry.organizationId,line:item,now}));
  }
  const itemCandidates = new Map(enquiry.items.slice(0, cap).map((item) => {
    const gasket = gasketCandidates.get(item.id);
    if(gasket)return [item.id,gasket.map(x=>({supplierId:x.supplierId,supplierEmail:x.email,score:0}))] as [string,Record<string,unknown>[]];
    const result = results.get(item.id) ?? {};
    const candidates = result.action === "DISCOVER" && Array.isArray(result.qualified)
      ? result.qualified.filter((candidate): candidate is Record<string, unknown> =>
        Boolean(candidate && typeof candidate === "object" && typeof candidate.supplierId === "string"))
      : [];
    return [item.id, candidates];
  }));
  const supplierIds = [...new Set([...activeThreads.map((thread) => thread.supplierId), ...[...itemCandidates.values()].flat().map((candidate) => String(candidate.supplierId))])];
  const priorEvidenceSupplierIds = [...new Set(evidenceRows.filter((e) => e.source === "PRIOR_QUOTE" && e.supplierId != null).map((e) => e.supplierId!))];
  const [supplierRows, priorReplies] = await Promise.all([
    client.supplier.findMany({
      where: { id: { in: supplierIds } },
      select: {
        id: true, name: true, email: true, domain: true, website: true, status: true, identityStatus: true, brands: true,
        isDemo: true, notes: true, doNotContact: true, bouncedAt: true,
        contacts: { where: { organizationId:enquiry.organizationId }, select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] },
      },
    }),
    // Existing REQUESTED/SENT quote rows are copies of our RFQs, not supplier track record.
    client.supplierQuoteItem.findMany({
      where: { unitPrice: { gt: 0 }, quote: { supplierId: { in: priorEvidenceSupplierIds }, status: "RESPONDED" } },
      select: { description: true, quote: { select: { supplierId: true, enquiryId: true } } },
    }),
  ]);
  const priorCapabilities = new Set(priorReplies.filter((row) => row.quote.enquiryId !== enquiryId)
    .map((row) => row.quote.supplierId + ":" + normalizedDescription(row.description)));
  const supplierById = new Map(supplierRows.map((row) => [row.id, row]));
  // Manufacturer segregation (see manufacturerEligibility.ts): re-checked here so evidence
  // qualified before this rule, or by any other path, can never put a supplier on a line
  // whose mandatory manufacturer that supplier does not declare.
  const manufacturerLabels = await knownManufacturerLabels(client);
  const lineManufacturers = new Map<string, string | null>();
  for (const item of enquiry.items.slice(0, cap)) lineManufacturers.set(item.id, await mandatoryLineManufacturer(client, item, manufacturerLabels));
  const manufacturerCovered = (itemId: string, supplierId: string) => supplierCoversManufacturer(supplierById.get(supplierId)?.brands, lineManufacturers.get(itemId) ?? null);
  const excluded = new Set(excludedRows.map((row) => row.identifier.trim().toLowerCase()));
  let optionsBriefs = new Map<string,RequestedOptions>();
  // Keep the initial request distinct from evidence of an exact SKU or offer. This
  // internal brief cannot enter suppliers/lines, be grouped, freeze a recipient or dispatch.
  // Examine current source only for a retained known buyer with a missing-only line.
  if (enquiry.contactId && enquiry.channel==="EMAIL" && enquiry.items.slice(0,cap).some(isRequestedOptionsCandidate)) {
    const [source,buyer]=await Promise.all([
      client.message.findFirst({where:{enquiryId:enquiry.id,organizationId:enquiry.organizationId,channel:"EMAIL",direction:"INBOUND"},
        select:{id:true,organizationId:true,enquiryId:true,channel:true,direction:true,classification:true,subject:true,
          bodyHash:true,rawMeta:true,bodyRetained:true,body:true,bodyTablesJson:true,fromAddress:true,_count:{select:{attachments:true}}}}),
      client.contact.findFirst({where:{id:enquiry.contactId,organizationId:enquiry.organizationId,kind:"CUSTOMER"},
        select:{email:true,organizationId:true,kind:true}}),
    ]);
    optionsBriefs=sourceBackedOptions({enquiry,message:source,buyer,lines:enquiry.items,now,
      excluded:!source || excluded.has(source.fromAddress.trim().toLowerCase())});
  }
  const threadBySupplier = new Map(activeThreads.map((thread) => [thread.supplierId, thread]));
  const canonicalByEmail = new Map<string, string>();
  const reservedByLine = new Map<string, PriorOutreachSlot[]>();
  for (const thread of activeThreads) {
    const email = normalizeOutreachEmail(thread.supplierEmail);
    if (!email) continue;
    if (!canonicalByEmail.has(email)) canonicalByEmail.set(email, thread.supplierId);
    for (const line of thread.lines) {
      const reserved = reservedByLine.get(line.enquiryItemId) ?? [];
      // Keep the slot retrospectively, even if a line was removed or a send became uncertain.
      reserved.push({ supplierId: thread.supplierId, email, active: line.state !== "REMOVED" });
      reservedByLine.set(line.enquiryItemId, reserved);
    }
  }
  const bestByEmail = new Map<string, RankedSupplier>();
  const recognizedAliases = new Map<string, Set<string>>();
  const rankedByItem = new Map<string, RankedSupplier[]>();
  const sourceFirstRows=enquiry.items.some(item=>item.sourceKey?.startsWith("responses:")&&parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS);
  const company=sourceFirstRows||enquiry.items.some(item=>item.sourceKey?.startsWith("responses:"))?await client.organization.findUnique({where:{id:enquiry.organizationId},select:{inventoryMode:true}}):null;
  // Only a currently owned native enquiry can carry this distinct sourcing
  // policy proof; no legacy plan is silently reinterpreted.
  const sourceFirstCase=sourceFirstRows||company?.inventoryMode==="SOURCING_FIRST"?await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(client,enquiry.organizationId,enquiry.id):false;
  const sourceFirstSource=sourceFirstCase?(await (await import("../procurement/responsesAgent")).caseRequestSource(client,enquiry.organizationId,{enquiryId:enquiry.id,jobId:"",workerId:"",attempt:0})).data:null;
  for (const item of enquiry.items.slice(0, cap)) {
    const itemId = item.id;
    const candidates = itemCandidates.get(itemId) ?? [];
    const ranked: RankedSupplier[] = [];
    for (const candidate of candidates) {
      const row = supplierById.get(String(candidate.supplierId));
      if (row && !manufacturerCovered(itemId, row.id)) continue;
      if (!row || !["ACTIVE", "UNVERIFIED"].includes(row.status) || row.doNotContact || row.bouncedAt || row.isDemo ||
        /sample|test only|do not use/i.test(row.name + " " + (row.notes ?? ""))) continue;
      const email = normalizeOutreachEmail(candidate.supplierEmail);
      if (!email || email !== supplierOutreachAddress(row.email, row.contacts) ||
        [row.email, ...row.contacts.map((contact) => contact.email)].some((address) => excluded.has(address?.trim().toLowerCase() ?? ""))) continue;
      const previous = threadBySupplier.get(row.id);
      if (previous && (normalizeOutreachEmail(previous.supplierEmail) !== email || ["CLOSED", "DECLINED"].includes(previous.status))) continue;

      const exact = gasketCandidates.get(itemId);
      const exactRecipient = exact?.find(option=>option.supplierId===row.id&&option.email===email);
      if(exact&&!exactRecipient)continue;
      const evidence = (evidenceFor.get(itemId + ":" + row.id) ?? []).map((entry) => ({
        ...entry, details: parseJson<CapabilityEvidence>(entry.evidenceJson, {}),
      }));
      const isOwnedCatalog = (entry: typeof evidence[number]) => entry.source === "INTERNAL_CATALOG";
      const isComparableRfq = (entry: typeof evidence[number]) => entry.source === "PRIOR_QUOTE" &&
        typeof entry.details.capabilityText === "string" &&
        priorCapabilities.has(row.id + ":" + normalizedDescription(entry.details.capabilityText));
      const verifiedIdentity = row.identityStatus === "VERIFIED";
      const isManualEvidence = (entry: typeof evidence[number]) => verifiedIdentity && entry.source === "MANUAL_EVIDENCE";
      const isOfficialSite = (entry: typeof evidence[number]) =>
        entry.source === "SEARCH" && Boolean(entry.details.capabilityText) &&
        supplierSourcePurpose(entry.details.sourceUrl, entry.details.capabilityText) === "OTHER" &&
        explicitFastenerSellerEvidence(item.description,entry.details.capabilityText??"")!==false &&
        entry.details.observedProductPage === true && now.getTime() - entry.createdAt.getTime() < 48 * 60 * 60 * 1000 &&
        hasOfficialOutreachContact({
          supplierWebsite: row.website, supplierDomain: row.domain, email,
          capabilityUrl: entry.details.sourceUrl, contact: entry.details.contactProvenance,
        });
      const vetted = evidence.filter((entry) => exactRecipient?exactRecipient.evidenceIds.includes(entry.id):
        isOwnedCatalog(entry) || isComparableRfq(entry) || isManualEvidence(entry) || isOfficialSite(entry));
      if (!vetted.length) continue;
      const ownedCatalog = vetted.some(isOwnedCatalog);
      const respondedToComparableRfq = vetted.some(isComparableRfq);
      const officialSite = vetted.some(isOfficialSite);

      const entry: RankedSupplier = {
        supplierId: row.id,
        supplierName: row.name,
        email,
        vendorType: verifiedIdentity && row.status === "ACTIVE" ? "APPROVED" : "PROSPECT",
        specificCapability: !!exactRecipient || vetted.some((e) => e.details.compoundConfirmed === true),
        confirmedSpecCount: exactRecipient ? 14 : Math.max(0, ...vetted.map((e) => confirmedSpecifications(item, e.details.capabilityText ?? ""))),
        ownedCatalog, officialSite, verifiedIdentity, respondedToComparableRfq,
        relevanceScore: Number.isFinite(candidate.score) ? Number(candidate.score) : 0,
        sources: [...new Set(vetted.map((e) => e.source))].sort(),
        originSupplierId:row.id,evidence:shortlist?vetted.filter(e=>e.supplierId===row.id).map(e=>({id:e.id,source:e.source,observed:e.createdAt.valueOf(),digest:createHash("sha256").update(e.evidenceJson).digest("hex"),hasListedPrice:parseJson<{priceOnRequest?:boolean}>(e.evidenceJson,{}).priceOnRequest===false,exactSpec:e.details.compoundConfirmed===true})):[],
      };
      ranked.push(entry);
      const aliases = recognizedAliases.get(email) ?? new Set<string>();
      aliases.add(row.id);
      recognizedAliases.set(email, aliases);
      const best = bestByEmail.get(email);
      if (!best || compareOutreachCandidates(entry, best) < 0) bestByEmail.set(email, entry);
    }
    rankedByItem.set(itemId, ranked);
  }
  for (const [email, best] of bestByEmail) {
    if (!canonicalByEmail.has(email)) canonicalByEmail.set(email, best.supplierId);
  }

  for (const item of enquiry.items.slice(0, cap)) {
    const result = results.get(item.id) ?? {};
    const exactGasket = gasketCandidates.get(item.id);
    const action = exactGasket ? (exactGasket.length?"DISCOVER":"CLARIFY") : String(result.action ?? "");
    // A source-first marker left behind by a removed native owner must never
    // become legacy supplier eligibility. Keep the active-case guard below.
    if(!sourceFirstCase&&item.sourceKey?.startsWith("responses:")&&(company?.inventoryMode==="SOURCING_FIRST"||parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS||typeof result.sourceFirstDemandDigest==="string")){
      uncovered.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,reason:"Active native source-first case authority is absent. No supplier request may be prepared."});continue;
    }
    const sourceFirstRequired=Boolean(sourceFirstCase&&item.sourceKey?.startsWith("responses:")&&(company?.inventoryMode==="SOURCING_FIRST"||parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS));
    const sourceIntent=sourceFirstRequired&&sourceFirstSource?sourceFirstSourcingIntent(item,{org:enquiry.organizationId,enquiryId:enquiry.id,sourceId:sourceFirstSource.sourceId,sourceVersion:sourceFirstSource.sourceVersion,inventoryMode:company?.inventoryMode}):null;
    if(sourceFirstRequired&&(!sourceIntent||action!=="DISCOVER"||result.sourceFirstDemandDigest!==sourceIntent.demandDigest)){
      uncovered.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,reason:"Current source-first demand must be rechecked before supplier outreach. Physical inventory remains unknown."});
      continue;
    }
    const companyHold = companyHolds.get(item.id);
    if (companyHold) {
      uncovered.push({ enquiryItemId: item.id, lineNo: item.lineNo, description: item.description, reason: companyHold });
      continue;
    }
    if (action === "NONE") {
      lines.push({
        enquiryItemId: item.id, lineNo: item.lineNo, description: item.description, quantity: item.quantity ?? 0,
        unit: item.unit ?? "pcs", toSource: 0, fromStock: Number(result.stockQty ?? item.quantityFromStock ?? 0), supplierIds: [],
      });
      continue;
    }
    const exactMembers = exactGasket?.length ? new Set([item.id]) : new Set<string>();
    if (!canUseExactGasketRfqLine(item,exactMembers)) {
      uncovered.push({
        enquiryItemId: item.id, lineNo: item.lineNo, description: item.description,
        reason: exactGasket ? requisitionGasketHandoffHold : optionsBriefs.has(item.id)
          ? "Original request verified. A nonbinding supplier-options brief is available; no offer or purchase is approved."
          : "The current product line needs source review before supplier outreach.",
        ...(optionsBriefs.has(item.id) ? {supplierOptions:optionsBriefs.get(item.id)} : {}),
      });
      continue;
    }
    if (action !== "DISCOVER") {
      uncovered.push({
        enquiryItemId: item.id, lineNo: item.lineNo, description: item.description,
        reason: String(result.reason ?? "No qualified supplier evidence."),
      });
      continue;
    }

    const reserved = reservedByLine.get(item.id) ?? [];
    const candidates = (rankedByItem.get(item.id) ?? []).flatMap((candidate) => {
      const canonicalId = canonicalByEmail.get(candidate.email) ?? candidate.supplierId;
      if(exactGasket&&canonicalId!==candidate.supplierId)return [];
      if (!manufacturerCovered(item.id, candidate.supplierId) || !manufacturerCovered(item.id, canonicalId)) return [];
      // Never rewrite a historical line to a new contact or supplier alias.
      if (reserved.some((slot) => slot.supplierId === candidate.supplierId && slot.email === candidate.email)) return [candidate];
      const canonical = supplierById.get(canonicalId);
      const thread = threadBySupplier.get(canonicalId);
      if (!canonical || !["ACTIVE", "UNVERIFIED"].includes(canonical.status) || canonical.isDemo || canonical.doNotContact || canonical.bouncedAt ||
        /sample|test only|do not use/i.test(canonical.name + " " + (canonical.notes ?? "")) ||
        candidate.email !== supplierOutreachAddress(canonical.email, canonical.contacts) ||
        [canonical.email, ...canonical.contacts.map((contact) => contact.email)].some((address) => excluded.has(address?.trim().toLowerCase() ?? "")) ||
        (thread && ["CLOSED", "DECLINED"].includes(thread.status))) return [];
      if (!manufacturerCovered(item.id, canonicalId)) return [];
      return [{ ...candidate, supplierId: canonicalId, supplierName: canonical.name,
        vendorType: canonical.identityStatus === "VERIFIED" && canonical.status === "ACTIVE" ? "APPROVED" : "PROSPECT" }];
    });
    const eligible=shortlist?candidates.filter(c=>c.supplierId===c.originSupplierId&&shortlistOutreach([c],reserved,configuredContactLimit).length===1):[];
    shortlist?.observe?.(item.id,Number.isFinite(configuredContactLimit)?Math.max(0,Math.min(3,Math.trunc(configuredContactLimit!))):3,eligible);
    const requested=shortlist?.choices?.get(item.id);
    const chosen = shortlistOutreach(shortlist?.choices?eligible.filter(c=>requested?.includes(c.supplierId)):candidates, reserved, configuredContactLimit);
    if(shortlist?.choices&&requested&&(chosen.length!==requested.length||new Set(chosen.map(c=>c.supplierId)).size!==requested.length))throw Error("SHORTLIST_NATIVE_ELIGIBILITY_CHANGED");
    if (chosen.length === 0) {
      uncovered.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        reason: reserved.length
          ? "No further qualified automatic contacts are available; previous outreach slots remain reserved."
          : readOrdinaryNoContact(result.ordinaryNoContact) ? ordinaryNoContactDescription
            : "No vetted automatic outreach contact. Review supplier leads or confirm capability and contact details.",
      });
      continue;
    }
    const toSource = sourceIntent?sourceIntent.quantity:Math.max(0, Number(exactGasket?item.quantity:result.toSource ?? item.quantity ?? 0));
    const fromStock = sourceIntent||exactGasket ? 0 : Math.max(0, Number(result.stockQty ?? item.quantityFromStock ?? 0));
    const provisional = provisionalFastenerQuoteFields(item.fastenerSpecJson, isOwnerApprovalWorkflow(policy));
    lines.push({
      enquiryItemId: item.id, lineNo: item.lineNo, description: rfqLineDescription(item),
      manufacturer: lineManufacturer(item),
      quantity: item.quantity ?? toSource + fromStock, unit: item.unit ?? "pcs", toSource, fromStock,
      supplierIds: chosen.map((candidate) => candidate.supplierId),
      sourceVariant: normalizeDemandSpec(item).variantIdentity ?? "",
      ...(provisional.length ? { provisionalQuoteFields: provisional } : {}),
      ...(sourceIntent?{sourceFirstDemandDigest:sourceIntent.demandDigest}:{}),
    });
    for (const candidate of chosen) {
      const existing = suppliers.get(candidate.supplierId);
      if (existing) {
        existing.lines.push({ enquiryItemId: item.id, lineNo: item.lineNo });
        existing.sources = [...new Set([...existing.sources, ...candidate.sources])].sort();
      } else {
        suppliers.set(candidate.supplierId, {
          supplierId: candidate.supplierId, supplierName: candidate.supplierName, supplierEmail: candidate.email,
          vendorType: candidate.vendorType, sources: candidate.sources, lines: [{ enquiryItemId: item.id, lineNo: item.lineNo }],
        });
      }
    }
  }
  const duplicateContactGroups: PlanPayload["duplicateContactGroups"] = [];
  for (const [email, supplierIds] of recognizedAliases) {
    const winnerId = canonicalByEmail.get(email);
    if (supplierIds.size > 1 && winnerId && suppliers.has(winnerId)) duplicateContactGroups.push({ email, supplierIds: [...supplierIds].sort(), winnerId });
  }
  duplicateContactGroups.sort((a, b) => a.email.localeCompare(b.email));

  const versionRow = await client.sourcingOutreachPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  return {
    version: (versionRow?.version ?? 0) + 1,
    policyVersion: policy.version,
    createdAt: now.toISOString(),
    freezeAt: new Date(now.getTime() + policy.planningDeadlineHours * 60 * 60 * 1000).toISOString(),
    suppliers: [...suppliers.values()].sort((a, b) => a.supplierId.localeCompare(b.supplierId)),
    lines,
    manufacturerGroups: groupLinesByManufacturer(lines), uncovered, capBound: unprocessed.length > 0, unprocessed, duplicateContactGroups,
  };
}


function planHash(payload: PlanPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function threadTokenFor(enquiryId: string, supplierId: string, version: number): string {
  return createHash("sha256").update(`thread:${enquiryId}:${supplierId}:${version}`).digest("hex").slice(0, 24);
}

function correlationTokenFor(enquiryId: string, supplierId: string): string {
  return createHash("sha256").update(`corr:${enquiryId}:${supplierId}`).digest("hex").slice(0, 32);
}

export async function createOrUpdateCollectionPlan(enquiryId: string): Promise<{
  plan: Awaited<ReturnType<typeof db.sourcingOutreachPlan.create>>;
  payload: PlanPayload;
}> {
  return db.$transaction(async (tx) => {
    await lockCommercialEnquiry(tx, enquiryId);
    // A stale orchestrator read may reach this after another worker already froze.
    // Never produce a newer COLLECTING plan or unfreeze a committed tender.
    const frozen = await tx.sourcingOutreachPlan.findFirst({
      where: { enquiryId, status: "FROZEN" }, orderBy: { version: "desc" },
    });
    if (frozen) {
      const payload = parseJson<PlanPayload | null>(frozen.planJson, null) ?? await buildPlanPayload(enquiryId, tx);
      return { plan: frozen, payload };
    }
    return writeCollectionPlan(tx, enquiryId);
  }, { maxWait: 15_000, timeout: 60_000 });
}

async function writeCollectionPlan(client: Prisma.TransactionClient, enquiryId: string, shortlistVersion?:string): Promise<{
  plan: Awaited<ReturnType<typeof db.sourcingOutreachPlan.create>>;
  payload: PlanPayload;
}> {
  const baseline = await buildPlanPayload(enquiryId, client);
  const payload = shortlistVersion ? await (await import("../procurement/caseShortlist")).projectCaseShortlist(client,await requireTenantId(),enquiryId,shortlistVersion,baseline) : baseline;
  const existing = await client.sourcingOutreachPlan.findFirst({
    where: { enquiryId, status: "COLLECTING" },
    orderBy: { version: "desc" },
  });
  if (existing) {
    // While collecting, keep the row's version and timestamps stable so the
    // hash changes only when the plan itself changes.
    payload.version = existing.version;
    payload.createdAt = existing.createdAt.toISOString();
    payload.freezeAt = existing.freezeAt?.toISOString() ?? payload.freezeAt;
  }
  const hash = planHash(payload);
  if (existing) {
    if (existing.hash === hash) {
      return { plan: existing, payload: parseJson<PlanPayload>(existing.planJson, payload) };
    }
    // Reuse version while collecting only if freezeAt has not passed; otherwise
    // supersede and start a new version.
    const now = sourcingNow();
    if (existing.freezeAt && existing.freezeAt.getTime() > now.getTime()) {
      const updated = await client.sourcingOutreachPlan.update({
        where: { id: existing.id },
        data: {
          hash,
          policyVersion: payload.policyVersion,
          lineCount: payload.lines.filter((line) => line.toSource > 0).length,
          supplierCount: payload.suppliers.length,
          planJson: stringifyJson(payload),
          freezeAt: existing.freezeAt,
        },
      });
      return { plan: updated, payload };
    }
    await client.sourcingOutreachPlan.update({
      where: { id: existing.id },
      data: { status: "SUPERSEDED" },
    });
    payload.version = existing.version + 1;
    payload.createdAt = sourcingNow().toISOString();
  }
  const freezeAt = new Date(sourcingNow().getTime() + (await policyHours(client)) * 60 * 60 * 1000);
  payload.freezeAt = freezeAt.toISOString();
  const plan = await client.sourcingOutreachPlan.create({
    data: {
      enquiryId,
      version: payload.version,
      status: "COLLECTING",
      policyVersion: payload.policyVersion,
      freezeAt,
      lineCount: payload.lines.filter((line) => line.toSource > 0).length,
      supplierCount: payload.suppliers.length,
      planJson: stringifyJson(payload),
      hash: planHash(payload),
    },
  });
  await client.sourcingEvent.create({
    data: {
      enquiryId,
      type: "plan.collecting",
      payloadJson: stringifyJson({
        planId: plan.id,
        version: plan.version,
        lineCount: plan.lineCount,
        supplierCount: plan.supplierCount,
        freezeAt: freezeAt.toISOString(),
      }),
    },
  });
  return { plan, payload };
}

async function policyHours(client: Prisma.TransactionClient): Promise<number> {
  const policy = await client.sourcingPolicy.findFirst({ select: { planningDeadlineHours: true } });
  return policy?.planningDeadlineHours ?? 24;
}

export async function enqueueUnattendedMessage(input: {
  enquiryId: string;
  threadId: string | null;
  kind: "RFQ_INITIAL" | "RFQ_AMENDMENT" | "CLARIFICATION" | "REMINDER" | "NEGOTIATION" | "CUSTOMER_QUOTE" | "CUSTOMER_PO" | "CUSTOMER_INVOICE";
  round: number;
  operationKey: string;
  recipient: string;
  subject: string;
  body: string;
  attachments?: TransportAttachment[];
  attachmentStorage?: Array<{ filename: string; contentType: string; storagePath: string; sha256: string; sizeBytes: number }>;
  html?: string | null;
  batchId?: string | null;
  policyVersion: number | null;
  decision: Record<string, unknown>;
  relatedType?: string | null;
  relatedId?: string | null;
  metadata?: Record<string, unknown>;
}, transaction?: { client: Prisma.TransactionClient; senderAddress: string | null }): Promise<{ message: Awaited<ReturnType<typeof db.sourcingMessage.findUnique>>; created: boolean; outboundId: string | null }> {
  const client = transaction?.client ?? db;
  const ledger = transaction?.client ?? rawDb;
  const organizationId = await requireTenantId();
  const existing = await client.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId, operationKey: input.operationKey } },
  });
  if (existing) {
    return {
      message: existing,
      created: false,
      outboundId: existing.outboundMessageId,
    };
  }

  // Bind this message to its mailbox role before the durable ledger row is
  // written. In split mode a disconnected role still records the intended
  // mailbox so the dispatch blocks with a clear reason and never uses the other.
  const mailboxRole = mailboxRoleForOutboundKind(input.kind);
  const senderAddress = transaction ? transaction.senderAddress : await mailboxSenderForRole(mailboxRole);

  if (organizationId.startsWith("argus-mailtrial-")) { const r=trialRoute(organizationId); if(!r||!mailboxRole)throw Error("Missing scoped trial sender"); input={...input,subject:stageSubject(r,mailboxRole,senderAddress,input.recipient,input.subject)}; }

  // Durable ledger row first: PENDING. The unique (organizationId, operationKey)
  // constraint prevents duplicate enqueue on retries.
  const outboundId = randomUUID();
  await ledger.$executeRaw`
    INSERT INTO "OutboundMessage"
      ("id", "organizationId", "operationKey", "kind", "channel", "recipient", "subject", "body",
       "status", "attempts", "maxAttempts", "metadataJson", "relatedType", "relatedId", "createdAt", "updatedAt")
    VALUES
      (${outboundId}, ${organizationId}, ${input.operationKey}, ${outboundKind(input.kind)}, 'EMAIL',
       ${input.recipient}, ${input.subject}, ${input.body}, 'PENDING', 0, 4,
       ${stringifyJson({
         ...(input.metadata ?? {}),
         enquiryId: input.enquiryId,
         threadId: input.threadId,
         batchId: input.batchId ?? null,
         sourcingKind: input.kind,
         mailboxRole,
         senderAddress,
         attachmentStorage: input.attachmentStorage ?? [],
         html: input.html ?? null,
         attachments: (input.attachments ?? []).map((file) => ({
           filename: file.filename,
           contentType: file.contentType,
           size: file.content.length,
         })),
       })},
       ${input.relatedType ?? "Enquiry"}, ${input.relatedId ?? input.enquiryId}, now(), now())
    ON CONFLICT ("organizationId", "operationKey") DO NOTHING
  `;
  const outboundRows = await ledger.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "OutboundMessage"
     WHERE "organizationId" = ${organizationId} AND "operationKey" = ${input.operationKey}
     LIMIT 1
  `;
  const resolvedOutboundId = outboundRows[0]?.id ?? outboundId;
  let message;
  try {
    message = await client.sourcingMessage.create({
      data: {
        enquiryId: input.enquiryId,
        threadId: input.threadId,
        kind: input.kind,
        round: input.round,
        operationKey: input.operationKey,
        status: "QUEUED",
        recipient: input.recipient,
        subject: input.subject,
        body: input.body,
        attachmentsJson: stringifyJson(
          (input.attachments ?? []).map((file) => ({
            filename: file.filename,
            contentType: file.contentType,
            size: file.content.length,
          })),
        ),
        attachmentStorageJson: stringifyJson(input.attachmentStorage ?? []),
        batchId: input.batchId ?? null,
        outboundMessageId: resolvedOutboundId,
        policyVersion: input.policyVersion,
        mailboxRole,
        senderAddress,
        decisionJson: stringifyJson({ ...input.decision, mailboxRole, ...(input.html ? { html: input.html } : {}) }),
      },
    });
  } catch (error) {
    if (transaction) throw error; // A failed SQL statement aborts a PostgreSQL transaction.
    // Concurrent enqueue with the same operation key: return the winner.
    const raced = await client.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId, operationKey: input.operationKey } },
    });
    if (raced) return { message: raced, created: false, outboundId: raced.outboundMessageId };
    throw error;
  }
  return { message, created: true, outboundId: resolvedOutboundId };
}

function outboundKind(kind: string): string {
  if (kind === "CUSTOMER_QUOTE") return "CUSTOMER_QUOTATION";
  if (kind === "CUSTOMER_PO") return "PURCHASE_ORDER";
  if (kind === "CUSTOMER_INVOICE") return "CUSTOMER_INVOICE";
  if (kind === "NEGOTIATION" || kind === "CLARIFICATION" || kind === "RFQ_AMENDMENT") return "SUPPLIER_RFQ";
  if (kind === "REMINDER") return "SUPPLIER_REMINDER";
  return "SUPPLIER_RFQ";
}

/**
 * Freeze the outreach plan and enqueue the initial RFQ per supplier. One email
 * per participating supplier covers the whole grouped snapshot, never one
 * email per line. Safe to call repeatedly; duplicate operation keys are ignored.
 */
export function awaitingEligibleSuppliers(sourcingLineCount: number, unprocessedCount: number, eligibleSupplierCount: number): boolean {
  return eligibleSupplierCount === 0 && (sourcingLineCount > 0 || unprocessedCount > 0);
}

type BeforeRfqFreeze=(client:Prisma.TransactionClient,payload:PlanPayload,senderAddress:string|null)=>Promise<void|string>;
function frozenOutreachGrant(scope:string|undefined, verified:void|string):string|undefined {
  // A standing planning scope is not an actual delivery authorization. Only the
  // server-owned verified transaction callback may replace it with the per-case grant.
  if(scope?.startsWith("standing:")){
    if(typeof verified!=="string"||!verified.startsWith("durable:"))throw Error("DURABLE_OUTREACH_GRANT_REQUIRED");
    return verified;
  }
  if(verified!==undefined&&verified!==scope)throw Error("OUTREACH_GRANT_CHANGED");
  return scope;
}
export const nativeFreezeReceiptKey=(id:string)=>"procurement.case.rfq.freeze.v1:"+id;
export async function nativeFrozenDraftProof(c:Prisma.TransactionClient,org:string,enquiryId:string,planId:string,p:PlanPayload,planDigest:string,sourceVersion:string,senderAddress:string|null,grant:string){
 if(!senderAddress||!grant||p.suppliers.length<1||new Set(p.suppliers.map(x=>x.supplierId)).size!==p.suppliers.length)throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
 const actual=await c.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:"RFQ_INITIAL",batchId:null},orderBy:{operationKey:"asc"}});
 if(actual.length!==p.suppliers.length)throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
 const proofs:unknown[]=[];
 for(const m of actual){
  const thread=m.threadId?await c.supplierThread.findFirst({where:{organizationId:org,id:m.threadId,enquiryId},include:{lines:{orderBy:{lineNo:"asc"}}}}):null;
  const supplier=p.suppliers.find(x=>x.supplierId===thread?.supplierId);
  const l=m.outboundMessageId?await c.outboundMessage.findFirst({where:{organizationId:org,id:m.outboundMessageId,operationKey:m.operationKey}}):null;
  if(!thread||!supplier||!l||m.operationKey!==`rfq-initial:${planId}:${supplier.supplierId}`||m.recipient!==supplier.supplierEmail.toLowerCase()||thread.supplierEmail!==m.recipient||
    m.mailboxRole!=="PROCUREMENT"||m.senderAddress!==senderAddress||m.round!==1||m.policyVersion!==p.policyVersion||l.kind!=="SUPPLIER_RFQ"||l.channel!=="EMAIL"||
    l.relatedType!=="Enquiry"||l.relatedId!==enquiryId||l.recipient!==m.recipient||l.subject!==m.subject||l.body!==m.body)throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
  const selected=p.lines.filter(x=>supplier.lines.some(y=>y.enquiryItemId===x.enquiryItemId));
  if(selected.length!==supplier.lines.length||thread.lines.length!==selected.length||selected.some(x=>!thread.lines.some(y=>y.enquiryItemId===x.enquiryItemId&&y.lineNo===x.lineNo&&y.requestedQty===x.toSource&&y.unit===x.unit&&y.state==="ACTIVE")))throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
  const decision=parseJson<Record<string,unknown>>(m.decisionJson,{}),metadata=parseJson<Record<string,unknown>>(l.metadataJson,{});
  if(decision.planHash!==planDigest||decision.responsesOutreachGrant!==grant||JSON.stringify(decision.rfqLineSnapshot)!==JSON.stringify(selected)||
    metadata.planId!==planId||metadata.supplierId!==supplier.supplierId||metadata.enquiryId!==enquiryId||metadata.threadId!==thread.id||metadata.sourcingKind!=="RFQ_INITIAL"||metadata.mailboxRole!==m.mailboxRole||metadata.senderAddress!==senderAddress||
    (decision.html??null)!==(metadata.html??null)||JSON.stringify(metadata.attachmentStorage??[])!==m.attachmentStorageJson||JSON.stringify(metadata.attachments??[])!==m.attachmentsJson)throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
  // A retry returns an existing receipt; never reinterpret an uncertain send.
  const pending=m.status==="QUEUED"&&l.status==="PENDING"&&l.attempts===0&&!m.sentAt&&!l.sentAt&&!m.providerMessageId&&!l.providerMessageId&&!thread.firstSentAt&&!l.claimToken;
  const sent=["SENT","SIMULATED"].includes(m.status)&&l.status==="SENT"&&l.attempts>0&&!!m.sentAt&&!!l.sentAt&&!!m.providerMessageId&&m.providerMessageId===l.providerMessageId;
  if(!pending&&!sent)throw Error("NATIVE_FROZEN_DRAFT_STATUS_NEEDS_RECONCILIATION");
  proofs.push([m.id,l.id,m.operationKey,thread.id,thread.correlationToken,thread.token,thread.lines.map(y=>[y.id,y.enquiryItemId,y.lineNo,y.requestedQty,y.unit,y.state]),m.recipient,m.subject,m.body,m.attachmentsJson,m.attachmentStorageJson,
    decision.planHash,decision.planVersion,decision.responsesOutreachGrant,decision.rfqLineSnapshot,decision.html??null,decision.ordinaryBuyerBindings??null,decision.gasketRfq??null,metadata.planId,metadata.supplierId,metadata.lineCount,l.relatedType,l.relatedId,...(decision.ordinaryPublicSellerBindings!==undefined?[decision.ordinaryPublicSellerBindings]:[])]);
 }
 return createHash("sha256").update(JSON.stringify([org,enquiryId,planId,sourceVersion,planDigest,p,grant,senderAddress,proofs])).digest("hex");
}
/** Reuse the immutable native freeze proof for delayed no-reply research. A
 * changed, failed or unconfirmed initial transmission is not reminder authority. */
export async function verifiedNativeReminderPlan(c:Prisma.TransactionClient,org:string,enquiryId:string,sourceVersion:string,sender:string,grant:string){
 try{
  const p=await c.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId,status:"FROZEN"},orderBy:{version:"desc"}});if(!p)return null;
  const payload=parseJson<PlanPayload|null>(p.planJson,null),receipt=await c.appSetting.findFirst({where:{organizationId:org,key:nativeFreezeReceiptKey(p.id)}});
  if(!payload||!receipt||p.hash!==planHash(payload)||receipt.value!==await nativeFrozenDraftProof(c,org,enquiryId,p.id,payload,p.hash,sourceVersion,sender,grant))return null;
  return {id:p.id,hash:p.hash,proof:receipt.value,payload};
 }catch{return null;}
}
export async function freezeOutreachPlan(enquiryId: string, presentation?: RfqPresentation | null,verify?:BeforeRfqFreeze,grant?:string,shortlistVersion?:string): Promise<{
  planId: string;
  version: number;
  createdMessages: number;
  outreachGrantId?: string;
  supplierThreads: Array<{ threadId: string; supplierId: string; lineCount: number }>;
}> {
  const senderAddress = await mailboxSenderForRole("PROCUREMENT");
  return db.$transaction(async (client) => {
    await lockCommercialEnquiry(client, enquiryId);
    const caseOwner=await client.appSetting.findFirst({where:{organizationId:await requireTenantId(),key:"procurement.case.v2:"+enquiryId},select:{value:true}});
    if(caseOwner&&(!shortlistVersion||!verify||!grant||parseJson<{version?:string}>(caseOwner.value,{}).version!==shortlistVersion))throw Error("SHORTLIST_SELECTION_REQUIRED");
    if(shortlistVersion&&!caseOwner)throw Error("SHORTLIST_SOURCE_OR_POLICY_CHANGED");
    const existing = await client.sourcingOutreachPlan.findFirst({
      where: { enquiryId, status: "FROZEN" },
      orderBy: { version: "desc" },
    });
    if (existing) {
      let effectiveGrant=grant;
      if(verify){
        const p=parseJson<PlanPayload|null>(existing.planJson,null);if(!p)throw Error("FROZEN_PLAN_UNREADABLE");
        effectiveGrant=frozenOutreachGrant(grant,await verify(client,p,senderAddress));
        const now=await buildPlanPayload(enquiryId,client);
        const current=shortlistVersion?await (await import("../procurement/caseShortlist")).projectCaseShortlist(client,await requireTenantId(),enquiryId,shortlistVersion,now,existing.id):now;
        if(frozenOutreachGrant(grant,await verify(client,current,senderAddress))!==effectiveGrant)throw Error("OUTREACH_GRANT_CHANGED");
        if(shortlistVersion){
         const org=await requireTenantId(),receipt=await client.appSetting.findFirst({where:{organizationId:org,key:nativeFreezeReceiptKey(existing.id)}});
         if(!effectiveGrant||!receipt||existing.hash!==planHash(p)||receipt.value!==await nativeFrozenDraftProof(client,org,enquiryId,existing.id,p,existing.hash,shortlistVersion,senderAddress,effectiveGrant))throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
        }
      }
      const threads = await client.supplierThread.findMany({ where: { enquiryId,...(shortlistVersion?{supplierId:{in:parseJson<PlanPayload|null>(existing.planJson,null)?.suppliers.map(s=>s.supplierId)??[]}}:{}) }, include: { lines: true } });
      return { planId: existing.id, version: existing.version, createdMessages: 0,...(effectiveGrant?{outreachGrantId:effectiveGrant}:{}),
        supplierThreads: threads.map((thread) => ({
          threadId: thread.id, supplierId: thread.supplierId,
          lineCount: thread.lines.filter((line) => line.state !== "REMOVED").length,
        })) };
    }
    return freezeOutreachPlanLocked(client, enquiryId, senderAddress, presentation,verify,grant,shortlistVersion);
  }, { maxWait: 15_000, timeout: 60_000 });
}

async function freezeOutreachPlanLocked(client: Prisma.TransactionClient, enquiryId: string, senderAddress: string | null, presentation?: RfqPresentation | null, verify?:BeforeRfqFreeze,grant?:string,shortlistVersion?:string) {
  const { plan, payload } = await writeCollectionPlan(client, enquiryId,shortlistVersion);
  const effectiveGrant=frozenOutreachGrant(grant,verify?await verify(client,payload,senderAddress):undefined);
  const now = sourcingNow();
  if (plan.status === "COLLECTING") {
    await client.sourcingOutreachPlan.update({
      where: { id: plan.id },
      data: { status: "FROZEN", frozenAt: now },
    });
    await client.sourcingEvent.create({
      data: {
        enquiryId,
        type: "plan.frozen",
        payloadJson: stringifyJson({ planId: plan.id, version: plan.version, suppliers: payload.suppliers.length, lines: payload.lines.length }),
      },
    });
  } else if (plan.status !== "FROZEN") {
    throw new Error(`Outreach plan is ${plan.status} and cannot be frozen.`);
  }
  const enquiry = await client.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true, ...rfqCustomerTermSourceSelect },
  });
  const policy = await client.sourcingPolicy.findFirst();

  let createdMessages = 0;
  const supplierThreads: Array<{ threadId: string; supplierId: string; lineCount: number }> = [];
  const buyerRequirements = currentCustomerRfqRequirements(enquiry);
  if (buyerRequirements === null) return { planId: plan.id, version: plan.version, createdMessages, supplierThreads,...(effectiveGrant?{outreachGrantId:effectiveGrant}:{}) };
  for (const supplier of payload.suppliers) {
    if (supplier.lines.length === 0) continue;
    const supplierRow = await client.supplier.findUnique({
      where: { id: supplier.supplierId },
      select: { id: true, name: true, email: true, status: true, doNotContact: true, bouncedAt: true },
    });
    if (!supplierRow) continue;
    const lineItems = supplier.lines
      .map((line) => payload.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId))
      .filter((line): line is PlanLineEntry => Boolean(line && line.toSource > 0));
    if (lineItems.length === 0) continue;
    const gasketRfq = await currentGasketRfqSnapshots(client,{organizationId:enquiry.organizationId,supplierId:supplier.supplierId,
      recipient:supplier.supplierEmail,lines:lineItems.map(line=>({lineNo:line.lineNo,enquiryItemIds:[line.enquiryItemId]})),now});
    if (gasketRfq===null) continue;

    let thread = await client.supplierThread.findUnique({
      where: { organizationId_enquiryId_supplierId: { organizationId: await requireTenantId(), enquiryId, supplierId: supplier.supplierId } },
    });
    if (thread && (thread.firstSentAt || await client.sourcingMessage.findFirst({
      where: { threadId: thread.id, kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] } },
      select: { id: true },
    }))) continue;
    if (!thread) {
      thread = await client.supplierThread.create({
        data: {
          enquiryId,
          supplierId: supplier.supplierId,
          supplierEmail: supplier.supplierEmail.toLowerCase(),
          status: "OPEN",
          token: threadTokenFor(enquiryId, supplier.supplierId, payload.version),
          correlationToken: correlationTokenFor(enquiryId, supplier.supplierId),
        },
      });
    }
    supplierThreads.push({ threadId: thread.id, supplierId: supplier.supplierId, lineCount: lineItems.length });

    const activeLines = await client.supplierThreadLine.findMany({ where: { threadId: thread.id } });
    const existingKeys = new Set(activeLines.map((line) => line.enquiryItemId));
    for (const line of lineItems) {
      if (existingKeys.has(line.enquiryItemId)) continue;
      await client.supplierThreadLine.upsert({
        where: { threadId_enquiryItemId: { threadId: thread.id, enquiryItemId: line.enquiryItemId } },
        update: { state: "ACTIVE", requestedQty: line.toSource, lineNo: line.lineNo },
        create: {
          threadId: thread.id,
          enquiryItemId: line.enquiryItemId,
          lineNo: line.lineNo,
          requestedQty: line.toSource,
          unit: line.unit,
          state: "ACTIVE",
        },
      });
    }

    const operationKey = `rfq-initial:${plan.id}:${supplier.supplierId}`;
    const existingMessage = await client.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: await requireTenantId(), operationKey } },
    });
    if (existingMessage) continue;

    const { subject, body, html } = formatSupplierRfq({
      supplierName: supplier.supplierName || supplierRow.name,
      enquiryPublicRef: enquiry.publicRef,
      deliveryLocation: enquiry.deliveryLocation,
      deliveryDate: enquiry.deliveryDate,
      requestedCurrency: currentCustomerQuoteCurrency(enquiry),
      buyerRequirements,
      presentation,
      lines: lineItems.map((line) => ({ lineNo: line.lineNo, description: line.description, quantity: line.toSource, unit: line.unit, exactRequestedQuantity: line.fromStock === 0 ? line.quantity : undefined,
        gasketRfq:gasketRfq.find(snapshot=>snapshot.lineNo===line.lineNo),
        provisionalQuoteFields: policy?.commercialWorkflow === "OWNER_APPROVAL" ? line.provisionalQuoteFields : undefined })),
      correlationToken: thread.correlationToken,
      amendment: false,
    });
    if (!gasketRfqPayloadMatches(body,html,"legacy",gasketRfq)) throw new Error("Verified gasket draft did not retain the exact numbered specifications.");
    const permission = outreachPermission(policy ? loadPolicy(policy) : null);
    // Only a newly frozen native case can establish this prospective identity.
    // No commercial fallback may be manufactured from a reply or an older RFQ.
    const nativeCommercialFreeze=effectiveGrant&&shortlistVersion&&(await import("../procurement/defaultIntakePolicy")).nativeIntakeEnabled(),boundAt=new Date();
    const ordinaryPublicSellerBindings=nativeCommercialFreeze&&senderAddress&&effectiveGrant&&shortlistVersion
      ?await (await import("../procurement/publicOrdinarySellerAuthority")).capturePublicCaseSeller(client,{org:enquiry.organizationId,enquiryId,supplierId:supplier.supplierId,sender:supplier.supplierEmail.toLowerCase(),senderAddress,sourceVersion:shortlistVersion,lines:lineItems,boundAt,grantId:effectiveGrant,planId:plan.id}):[];
    const ordinaryBuyerBindings=nativeCommercialFreeze&&shortlistVersion
      ?await (await import("../procurement/signedOfferAuthority")).captureOrdinaryBuyerBindings(client,{org:enquiry.organizationId,enquiryId,supplierId:supplier.supplierId,sender:supplier.supplierEmail.toLowerCase(),sourceVersion:shortlistVersion,lines:lineItems,boundAt,publicBindings:ordinaryPublicSellerBindings})
      :[];
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: "RFQ_INITIAL",
      round: 1,
      operationKey,
      recipient: supplier.supplierEmail.toLowerCase(),
      subject,
      body,
      html,
      policyVersion: policy?.version ?? null,
      decision: {
        permission: permission.allowed ? "automatic_within_policy" : "blocked",
        reason: permission.allowed ? "Standing outreach permission covers this supplier and basket." : permission.reason,
        policyVersion: policy?.version ?? null,
        planVersion: payload.version,
        planHash: plan.hash,
        ...(effectiveGrant?{responsesOutreachGrant:effectiveGrant}:{}),
        rfqLineSnapshot: lineItems,
        ...(ordinaryBuyerBindings.length?{ordinaryBuyerBindings}:{}),
        ...(ordinaryPublicSellerBindings.length?{ordinaryPublicSellerBindings}:{}),
        ...(gasketRfq.length?{gasketRfq}:{}),
        simulatedClock: now.toISOString(),
      },
      metadata: { planId: plan.id, supplierId: supplier.supplierId, lineCount: lineItems.length },
    }, { client, senderAddress });
    if (enqueued.created) {
      createdMessages += 1;
      await ensureLegacySupplierQuote(client, {
        enquiryId,
        threadId: thread.id,
        supplierId: supplier.supplierId,
        supplierEmail: supplier.supplierEmail,
        correlationToken: thread.correlationToken,
        subject,
        lines: lineItems,
      });
    }
  }
  await client.sourcingOutreachPlan.update({
    where: { id: plan.id },
    data: { lineCount: payload.lines.filter((line) => line.toSource > 0).length, supplierCount: payload.suppliers.length },
  });
  if(shortlistVersion){
    const org=await requireTenantId();
    if(!effectiveGrant||plan.hash!==planHash(payload))throw Error("NATIVE_FROZEN_DRAFT_CHANGED");
    const proof=await nativeFrozenDraftProof(client,org,enquiryId,plan.id,payload,plan.hash,shortlistVersion,senderAddress,effectiveGrant);
    await client.appSetting.create({data:{organizationId:org,key:nativeFreezeReceiptKey(plan.id),value:proof}});
  }
  return { planId: plan.id, version: plan.version, createdMessages, supplierThreads,...(effectiveGrant?{outreachGrantId:effectiveGrant}:{}) };
}

async function ensureLegacySupplierQuote(client: Prisma.TransactionClient, input: {
  enquiryId: string;
  threadId: string;
  supplierId: string;
  supplierEmail: string;
  correlationToken: string;
  subject: string;
  lines: PlanLineEntry[];
}): Promise<void> {
  const existing = await client.supplierQuote.findUnique({ where: { correlationToken: input.correlationToken } });
  if (existing) {
    // Ensure per-item links are both present and carry lineNo. Legacy one-row quotes
    // created before grouped sourcing remain untouched.
    for (const line of input.lines) {
      const item = await client.supplierQuoteItem.findFirst({
        where: { quoteId: existing.id, enquiryItemId: line.enquiryItemId },
      });
      if (!item) {
        await client.supplierQuoteItem.create({
          data: {
            quoteId: existing.id,
            enquiryItemId: line.enquiryItemId,
            lineNo: line.lineNo,
            description: line.description,
            quantity: line.toSource,
            unit: line.unit,
            validityDate: existing.expiresAt,
          },
        });
      }
    }
    return;
  }
  const token = randomUUID().replace(/-/g, "");
  const policy = await client.sourcingPolicy.findFirst();
  const now = sourcingNow();
  const validityDays = policy?.quoteValidityDays ?? 14;
  const expiresAt = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);
  const quote = await client.supplierQuote.create({
    data: {
      supplierId: input.supplierId,
      enquiryItemId: input.lines[0]?.enquiryItemId ?? null,
      enquiryId: input.enquiryId,
      sourcingThreadId: input.threadId,
      token,
      correlationToken: input.correlationToken,
      status: "REQUESTED",
      roundNumber: 1,
      sentTo: input.supplierEmail,
      subject: input.subject,
      expiresAt,
    },
  });
  for (const line of input.lines) {
    await client.supplierQuoteItem.create({
      data: {
        quoteId: quote.id,
        enquiryItemId: line.enquiryItemId,
        lineNo: line.lineNo,
        description: line.description,
        quantity: line.toSource,
        unit: line.unit,
        validityDate: expiresAt,
      },
    });
  }
}

/**
 * Compare the latest plan against frozen thread lines and enqueue amended RFQs
 * for changed line coverage. Used when a new line is added after freeze, or
 * when a frozen line becomes stock-covered or newly uncovered.
 */
export async function queuePlanAmendments(enquiryId: string, presentation?: RfqPresentation | null): Promise<{
  createdMessages: number;
  addedLines: number;
  removedLines: number;
}> {
  const senderAddress = await mailboxSenderForRole("PROCUREMENT");
  return db.$transaction(async (client) => {
    await lockCommercialEnquiry(client, enquiryId);
    return queuePlanAmendmentsLocked(client, enquiryId, senderAddress, presentation);
  }, { maxWait: 15_000, timeout: 60_000 });
}

/** Recovery uses only current, already-qualified planner evidence. No discovery, other messages, or previously covered lines. */
export async function recoverUncoveredRfqLines(input: { enquiryId: string; enquiryItemIds: readonly string[]; presentation?: RfqPresentation | null }) {
  const requested = [...new Set(input.enquiryItemIds.map((id) => id.trim()))];
  if (!input.enquiryId.trim() || !requested.length || requested.length > 50 || requested.some((id) => !id)) throw new Error("Select 1-50 exact enquiry lines.");
  const senderAddress = await mailboxSenderForRole("PROCUREMENT");
  const staged = await db.$transaction(async (client) => {
    await lockCommercialEnquiry(client, input.enquiryId);
    const enquiry = await client.enquiry.findUnique({ where: { id: input.enquiryId }, select: { id: true } });
    if (!enquiry) throw new Error("Enquiry not found.");
    const matched = await client.enquiryItem.count({ where: { enquiryId: enquiry.id, retiredAt: null, id: { in: requested } } });
    if (matched !== requested.length) throw new Error("Every line must be active and belong to this enquiry.");
    const row = await client.sourcingPolicy.findFirst();
    const policy = row ? loadPolicy(row) : null;
    if (!policy || policy.sourcingMode !== "LEGACY_ENQUIRY" || !outreachPermission(policy).allowed) throw new Error("Legacy supplier outreach is not enabled.");
    return queuePlanAmendmentsLocked(client, enquiry.id, senderAddress, input.presentation, new Set(requested));
  }, { maxWait: 15_000, timeout: 60_000 });
  const dispatch = await dispatchPendingForEnquiry(input.enquiryId, { exactRfqMessageIds: staged.messageIds });
  return { ...staged, dispatch };
}

async function queuePlanAmendmentsLocked(client: Prisma.TransactionClient, enquiryId: string, senderAddress: string | null, presentation?: RfqPresentation | null, allowedItemIds?: ReadonlySet<string>) {
  if(await client.appSetting.findFirst({where:{organizationId:await requireTenantId(),key:"procurement.case.v2:"+enquiryId},select:{key:true}}))throw Error("SHORTLIST_AMENDMENT_REQUIRES_NEW_DECISION");
  const frozen = await client.sourcingOutreachPlan.findFirst({
    where: { enquiryId, status: "FROZEN" },
    orderBy: { version: "desc" },
  });
  if (!frozen) return { createdMessages: 0, addedLines: 0, removedLines: 0, messageIds: [] as string[] };
  const payload = await buildPlanPayload(enquiryId, client);
  const changesBySupplier = new Map<
    string,
    {
      supplier: PlanSupplierEntry | null;
      added: PlanLineEntry[];
      removed: Array<{ enquiryItemId: string; lineNo: number; description: string; quantity: number; unit: string }>;
    }
  >();
  const activeThreads = await client.supplierThread.findMany({
    where: { enquiryId },
    include: { lines: true },
  });
  // Historical reservations include uncertain, failed-safe and removed lines; this operator recovery never retries them.
  const excludedFromRecovery = new Set(activeThreads.flatMap((thread) => thread.lines.map((line) => line.enquiryItemId)));
  if (allowedItemIds) {
    const ids = [...allowedItemIds];
    const [single, grouped, held] = await Promise.all([
      client.supplierQuote.findMany({ where: { enquiryItemId: { in: ids } }, select: { enquiryItemId: true } }),
      client.supplierQuoteItem.findMany({ where: { enquiryItemId: { in: ids } }, select: { enquiryItemId: true } }),
      client.sourcingMessage.findMany({ where: { enquiryId, batchId: null, kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] }, status: { in: ["QUEUED", "SENDING", "UNKNOWN", "UNCERTAIN", "FAILED_SAFE"] } }, select: { threadId: true, decisionJson: true } }),
    ]);
    for (const quote of [...single, ...grouped]) if (quote.enquiryItemId) excludedFromRecovery.add(quote.enquiryItemId);
    const candidateLines = await client.enquiryItem.findMany({ where: { enquiryId, id: { in: ids } }, select: { id: true, lineNo: true } });
    for (const message of held) {
      const sentLineNumbers = parseJson<{ addedLineNos?: unknown }>(message.decisionJson, {}).addedLineNos;
      if (Array.isArray(sentLineNumbers) && sentLineNumbers.length && sentLineNumbers.every((n) => Number.isInteger(n))) {
        for (const line of candidateLines) if (sentLineNumbers.includes(line.lineNo)) excludedFromRecovery.add(line.id);
      } else if (!activeThreads.some((thread) => thread.id === message.threadId && thread.lines.length > 0)) {
        throw new Error("An existing RFQ has unresolved delivery and cannot be scoped to specific lines. Reconcile it first.");
      }
    }
  }
  const canInclude = (line: PlanLineEntry | undefined): line is PlanLineEntry => Boolean(line && line.toSource > 0 && (!allowedItemIds || allowedItemIds.has(line.enquiryItemId) && !excludedFromRecovery.has(line.enquiryItemId)));
  const stockCoveredIds = new Set(payload.lines.filter((line) => line.toSource === 0 && line.fromStock >= line.quantity)
    .map((line) => line.enquiryItemId));
  const retiredIds = new Set((await client.enquiryItem.findMany({
    where: { enquiryId, retiredAt: { not: null } }, select: { id: true },
  })).map((line) => line.id));
  const threadBySupplier = new Map(activeThreads.map((thread) => [thread.supplierId, thread]));

  for (const thread of activeThreads) {
    const supplier = payload.suppliers.find((entry) => entry.supplierId === thread.supplierId) ?? null;
    const wanted = new Map(
      (supplier?.lines ?? [])
        .map((lineRef) => payload.lines.find((line) => line.enquiryItemId === lineRef.enquiryItemId))
        .filter(canInclude)
        .map((line) => [line.enquiryItemId, line]),
    );
    const active = thread.lines.filter((line) => line.state !== "REMOVED");
    const added = [...wanted.values()].filter((line) => !active.some((existing) => existing.enquiryItemId === line.enquiryItemId));
    const removed = allowedItemIds ? [] : active
      .filter((line) => stockCoveredIds.has(line.enquiryItemId) || retiredIds.has(line.enquiryItemId))
      .map((line) => ({
        enquiryItemId: line.enquiryItemId,
        lineNo: line.lineNo,
        description: payload.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId)?.description ?? "Line removed",
        quantity: line.requestedQty,
        unit: line.unit,
      }));
    if (added.length > 0 || removed.length > 0) {
      changesBySupplier.set(thread.supplierId, { supplier, added, removed });
    }
  }
  for (const supplier of payload.suppliers) {
    if (threadBySupplier.has(supplier.supplierId)) continue;
    const lines = supplier.lines
      .map((lineRef) => payload.lines.find((line) => line.enquiryItemId === lineRef.enquiryItemId))
      .filter(canInclude);
    if (lines.length > 0) changesBySupplier.set(supplier.supplierId, { supplier, added: lines, removed: [] });
  }

  const enquiry = await client.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true, ...rfqCustomerTermSourceSelect },
  });
  const policy = await client.sourcingPolicy.findFirst();
  const now = sourcingNow();
  let createdMessages = 0;
  const messageIds: string[] = [];
  let addedLines = 0;
  let removedLines = 0;
  const buyerRequirements = currentCustomerRfqRequirements(enquiry);
  if (buyerRequirements === null) return { createdMessages, addedLines, removedLines, messageIds };

  for (const [supplierId, change] of changesBySupplier) {
    const supplier = change.supplier;
    if (!supplier) continue;
    const gasketRfq = await currentGasketRfqSnapshots(client,{organizationId:enquiry.organizationId,supplierId,
      recipient:supplier.supplierEmail,lines:change.added.map(line=>({lineNo:line.lineNo,enquiryItemIds:[line.enquiryItemId]})),now});
    if (gasketRfq===null) continue;
    let thread = threadBySupplier.get(supplierId);
    if (!thread) {
      thread = await client.supplierThread.create({
        data: {
          enquiryId,
          supplierId,
          supplierEmail: supplier.supplierEmail.toLowerCase(),
          status: "OPEN",
          token: threadTokenFor(enquiryId, supplierId, payload.version),
          correlationToken: correlationTokenFor(enquiryId, supplierId),
        },
        include: { lines: true },
      });
    }
    const priorRfq = thread.firstSentAt ?? await client.sourcingMessage.findFirst({
      where: { threadId: thread.id, kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] } },
      select: { id: true },
    });
    const amendment = Boolean(priorRfq);
    const round = amendment ? Math.max(1, thread.round) + 1 : 1;
    // This entire enquiry is locked and committed with its outbound ledger and line reservations.
    const operationKey = amendment
      ? 'rfq-amendment:' + [enquiryId, supplierId, payload.version, round].join(":")
      : 'rfq-initial:' + [frozen.id, supplierId].join(":");
    const existingMessage = await client.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: await requireTenantId(), operationKey } },
    });
    if (existingMessage) continue;
    const { subject, body, html } = formatSupplierRfq({
      supplierName: supplier.supplierName,
      enquiryPublicRef: enquiry.publicRef,
      deliveryLocation: enquiry.deliveryLocation,
      deliveryDate: enquiry.deliveryDate,
      requestedCurrency: currentCustomerQuoteCurrency(enquiry),
      buyerRequirements,
      presentation,
      lines: change.added.map((line) => ({ lineNo: line.lineNo, description: line.description, quantity: line.toSource, unit: line.unit, exactRequestedQuantity: line.fromStock === 0 ? line.quantity : undefined,
        gasketRfq:gasketRfq.find(snapshot=>snapshot.lineNo===line.lineNo),
        provisionalQuoteFields: policy?.commercialWorkflow === "OWNER_APPROVAL" ? line.provisionalQuoteFields : undefined })),
      removedLineNos: change.removed.map((line) => line.lineNo),
      correlationToken: thread.correlationToken,
      amendment,
    });
    if (change.added.length === 0 && change.removed.length === 0) continue;
    if (!gasketRfqPayloadMatches(body,html,"legacy",gasketRfq)) throw new Error("Verified gasket draft did not retain the exact numbered specifications.");
    const permission = outreachPermission(policy ? loadPolicy(policy) : null);
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: amendment ? "RFQ_AMENDMENT" : "RFQ_INITIAL",
      round,
      operationKey,
      recipient: supplier.supplierEmail.toLowerCase(),
      subject,
      body,
      html,
      policyVersion: policy?.version ?? null,
      decision: {
        permission: permission.allowed ? "automatic_within_policy" : "blocked",
        reason: permission.allowed ? "Standing outreach permission covers this supplier and basket." : permission.reason,
        planId: frozen.id,
        addedLineNos: change.added.map((line) => line.lineNo),
        rfqLineSnapshot: change.added,
        ...(gasketRfq.length?{gasketRfq}:{}),
        removedLineNos: change.removed.map((line) => line.lineNo),
        planVersion: payload.version,
        simulatedClock: now.toISOString(),
      },
      metadata: { supplierId, added: change.added.length, removed: change.removed.length },
    }, { client, senderAddress });
    if (!enqueued.created || !enqueued.message) continue;
    messageIds.push(enqueued.message.id);
    if (!amendment) {
      await ensureLegacySupplierQuote(client, {
        enquiryId, threadId: thread.id, supplierId, supplierEmail: supplier.supplierEmail,
        correlationToken: thread.correlationToken, subject, lines: change.added,
      });
    }
    if (enqueued.created) createdMessages += 1;
    addedLines += change.added.length;
    removedLines += change.removed.length;
    for (const line of change.added) {
      await client.supplierThreadLine.upsert({
        where: { threadId_enquiryItemId: { threadId: thread.id, enquiryItemId: line.enquiryItemId } },
        update: { state: "ACTIVE", requestedQty: line.toSource, lineNo: line.lineNo, unit: line.unit },
        create: {
          threadId: thread.id,
          enquiryItemId: line.enquiryItemId,
          lineNo: line.lineNo,
          requestedQty: line.toSource,
          unit: line.unit,
          state: "ACTIVE",
        },
      });
      await client.supplierQuoteItem.findFirst({ where: { quoteId: (await client.supplierQuote.findUnique({ where: { correlationToken: thread.correlationToken }, select: { id: true } }))?.id ?? "", enquiryItemId: line.enquiryItemId } });
      const amendmentQuote = await client.supplierQuote.findUnique({ where: { correlationToken: thread.correlationToken }, select: { id: true, expiresAt: true } });
      if (amendmentQuote) {
        const existingLine = await client.supplierQuoteItem.findFirst({
          where: { quoteId: amendmentQuote.id, enquiryItemId: line.enquiryItemId },
        });
        if (!existingLine) {
          await client.supplierQuoteItem.create({
            data: {
              quoteId: amendmentQuote.id,
              enquiryItemId: line.enquiryItemId,
              lineNo: line.lineNo,
              description: line.description,
              quantity: line.toSource,
              unit: line.unit,
              validityDate: amendmentQuote.expiresAt,
            },
          });
        }
      }
    }
    for (const line of change.removed) {
      await client.supplierThreadLine.updateMany({
        where: { threadId: thread.id, enquiryItemId: line.enquiryItemId },
        data: { state: "REMOVED" },
      });
    }
    for (const line of change.added) {
      await client.sourcingOfferVersion.updateMany({
        where: { enquiryId, enquiryItemId: line.enquiryItemId, threadId: thread.id, status: "SUPERSEDED" },
        data: { status: "VALID" },
      });
    }
    await client.supplierThread.update({
      where: { id: thread.id },
      data: { round },
    });
  }
  return { createdMessages, addedLines, removedLines, messageIds };
}

type DispatchMessage = NonNullable<Awaited<ReturnType<typeof db.sourcingMessage.findFirst>>>;

type PreparedCommercialDispatch = {
  ok: true;
  approval?: { id: string | null; type: string; entityId: string; hash: string };
  requireBoundApproval?: boolean;
  attachments: TransportAttachment[];
  threadId: string | null;
  inReplyTo: string | null;
  references: string | null;
  html: string | null;
  attachmentHashes: Array<{ filename: string; sha256: string; size: number }>;
  governorEvidence?: Record<string, unknown>;
  issuedShipmentAuthority?:{digest:string;snapshot:unknown};
};

const changedCommercialRecipient = "The document recipient changed or was removed. Review the document and approve again.";

function matchesCommercialRecipient(queued: string, current: string | null | undefined): boolean {
  const address = current?.trim().toLowerCase();
  return Boolean(address && address === queued.trim().toLowerCase());
}

async function prepareCommercialDispatch(
  message: DispatchMessage,
  policy: SourcingPolicyRecord | null,
): Promise<PreparedCommercialDispatch | { ok: false; reason: string; supplierSafetyHold?: true }> {
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  const html = typeof decision.html === "string" ? decision.html : null;
  const relatedId = typeof decision.relatedId === "string" ? decision.relatedId : null;
  const mailboxRole = mailboxRoleForOutboundKind(message.kind);
  const sender = (await mailboxAddressForRole(mailboxRole)) ??
    (await db.organization.findUnique({ where: { id: message.organizationId }, select: { email: true } }))?.email?.trim() ?? "";
  if ((message.mailboxRole && message.mailboxRole !== mailboxRole) ||
      (message.senderAddress && message.senderAddress.trim().toLowerCase() !== sender.trim().toLowerCase())) {
    return { ok: false, reason: "Queued mailbox changed. Review the document and approve again." };
  }
  if (message.kind === "CUSTOMER_QUOTE") {
    if (!relatedId) return { ok: false, reason: "Quotation identifier is missing from the queued message." };
    const quotation = await db.customerQuotation.findUnique({
      where: { id: relatedId },
      include: { items: {orderBy:{id:"asc"}}, enquiry: { select: { publicRef: true } } },
    });
    if (!quotation) return { ok: false, reason: "Quotation not found at dispatch." };
    if (!matchesCommercialRecipient(message.recipient, quotation.customerEmail)) {
      return { ok: false, reason: changedCommercialRecipient };
    }
    let attachmentBuffer: Buffer | null = null;
    if (quotation.pdfPath) {
      attachmentBuffer = await readBuffer(quotation.pdfPath).catch(() => null);
    }
    if (!attachmentBuffer) {
      const built = await buildQuotationPdfBuffer(quotation.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "quotation",
        number: quotation.quoteNumber,
        version: quotation.version,
        organizationId: quotation.organizationId,
        buffer: attachmentBuffer,
      });
      await db.customerQuotation.update({ where: { id: quotation.id }, data: { pdfPath: stored.storagePath, pdfGeneratedAt: sourcingNow() } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = quotationContentHash({
      quotation: {
        id: quotation.id,
        organizationId: quotation.organizationId,
        enquiryId: quotation.enquiryId,
        quoteNumber: quotation.quoteNumber,
        version: quotation.version,
        customerName: quotation.customerName,
        customerEmail: quotation.customerEmail,
        customerPhone: quotation.customerPhone,
        currency: quotation.currency,
        subtotal: quotation.subtotal,
        taxAmount: quotation.taxAmount,
        total: quotation.total,
        internalCostTotal: quotation.internalCostTotal,
        paymentTerms: quotation.paymentTerms,
        deliveryTerms: quotation.deliveryTerms,
        deliveryAddress: quotation.deliveryAddress,
        validityDate: quotation.validityDate,
        notes: quotation.notes,
        status: quotation.status,
        items: quotation.items.map((item) => ({
          description: item.description,
          specs: item.specs,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          lineTotal: item.lineTotal,
          leadTimeDays: item.leadTimeDays,
          certification: item.certification,
          countryOfOrigin: item.countryOfOrigin,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "CUSTOMER_QUOTATION",
      entityId: quotation.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Quotation approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "CUSTOMER_QUOTATION", entityId: quotation.id, hash: contentHash },
      attachments: [{ filename: `${quotation.quoteNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: quotation.providerThreadId ?? null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${quotation.quoteNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
      governorEvidence: {
        documentNumber: quotation.quoteNumber, currency: quotation.currency, total: quotation.total.toString(),
        terms: { payment: quotation.paymentTerms, delivery: quotation.deliveryTerms, validUntil: quotation.validityDate },
      },
    };
  }
  if (message.kind === "CUSTOMER_PO") {
    if (!relatedId) return { ok: false, reason: "Purchase order identifier is missing from the queued message." };
    const po = await db.purchaseOrder.findUnique({
      where: { id: relatedId },
      include: { lines: { orderBy: { lineNo: "asc" } }, supplier: true, salesOrder: true },
    });
    if (!po) return { ok: false, reason: "Purchase order not found at dispatch." };
    const shipment=await(await import("../procurement/partnerPurchase")).currentPurchaseShipment(db,po.organizationId,po);if(!shipment.ok)return {ok:false,reason:shipment.error};
    if (!matchesCommercialRecipient(message.recipient, po.supplier.email)) {
      return { ok: false, reason: changedCommercialRecipient };
    }
    let attachmentBuffer: Buffer | null = null;
    if (po.pdfPath) attachmentBuffer = await readBuffer(po.pdfPath).catch(() => null);
    if (!attachmentBuffer) {
      const built = await buildPurchaseOrderPdfBuffer(po.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "purchase-order",
        number: po.poNumber,
        version: po.version,
        organizationId: po.organizationId,
        buffer: attachmentBuffer,
      });
      await db.purchaseOrder.update({ where: { id: po.id }, data: { pdfPath: stored.storagePath } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = purchaseOrderContentHash({
      shipmentAuthorityDigest:shipment.authorityDigest,
      po: {
        id: po.id,
        organizationId: po.organizationId,
        poNumber: po.poNumber,
        version: po.version,
        supplierId: po.supplierId,
        currency: po.currency,
        subtotal: po.subtotal,
        taxAmount: po.taxAmount,
        total: po.total,
        paymentTerms: po.paymentTerms,
        deliveryTerms: po.deliveryTerms,
        deliveryLocation: po.deliveryLocation,
        expectedDeliveryDate: po.expectedDeliveryDate,
        supplierNotes: po.supplierNotes,
        lines: po.lines.map((line) => ({
          lineNo: line.lineNo,
          description: line.description,
          specs: line.specs,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          taxRatePct: line.taxRatePct,
          lineTotal: line.lineTotal,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "SUPPLIER_PO",
      entityId: po.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Purchase order approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "SUPPLIER_PO", entityId: po.id, hash: contentHash },
      ...(shipment.authorityDigest&&shipment.authoritySnapshot?{issuedShipmentAuthority:{digest:shipment.authorityDigest,snapshot:shipment.authoritySnapshot}}:{}),
      attachments: [{ filename: `${po.poNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: po.providerThreadId ?? null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${po.poNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
      governorEvidence: {
        documentNumber: po.poNumber, currency: po.currency, total: po.total.toString(),
        ...(shipment.charge?{goodsSubtotal:po.subtotal.toString(),supplierShipmentCharge:shipment.charge,taxAmount:po.taxAmount.toString(),shipmentAuthorityDigest:shipment.authorityDigest}:{}),
        terms: { payment: po.paymentTerms, delivery: po.deliveryTerms, location: po.deliveryLocation, expectedDeliveryDate: po.expectedDeliveryDate },
        lines: po.lines.map(({ lineNo, description, quantity, unit, unitPrice, lineTotal }) =>
          ({ lineNo, description, quantity, unit, unitPrice: unitPrice.toString(), lineTotal: lineTotal.toString() })),
      },
    };
  }
  if (message.kind === "CUSTOMER_INVOICE") {
    if (!relatedId) return { ok: false, reason: "Invoice identifier is missing from the queued message." };
    const invoice = await db.customerInvoice.findUnique({
      where: { id: relatedId },
      include: { lines: true, salesOrder: true, customer: true },
    });
    if (!invoice || invoice.status === "VOID") return { ok: false, reason: "Invoice was not found or was voided before dispatch." };
    if (!matchesCommercialRecipient(message.recipient, invoice.salesOrder.customerEmail)) {
      return { ok: false, reason: changedCommercialRecipient };
    }
    let attachmentBuffer: Buffer | null = null;
    if (invoice.pdfPath) attachmentBuffer = await readBuffer(invoice.pdfPath).catch(() => null);
    if (!attachmentBuffer) {
      const built = await buildInvoicePdfBuffer(invoice.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "invoice",
        number: invoice.invoiceNumber,
        version: 1,
        organizationId: invoice.organizationId,
        buffer: attachmentBuffer,
      });
      await db.customerInvoice.update({ where: { id: invoice.id }, data: { pdfPath: stored.storagePath } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = invoiceContentHash({
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        currency: invoice.currency,
        subtotal: invoice.subtotal,
        discountTotal: invoice.discountTotal,
        taxAmount: invoice.taxAmount,
        total: invoice.total,
        invoiceDate: invoice.invoiceDate,
        dueDate: invoice.dueDate,
        notes: invoice.notes,
        lines: invoice.lines.map((line) => ({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "CUSTOMER_INVOICE",
      entityId: invoice.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Invoice approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "CUSTOMER_INVOICE", entityId: invoice.id, hash: contentHash },
      requireBoundApproval: invoice.status === "AWAITING_APPROVAL",
      attachments: [{ filename: `${invoice.invoiceNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${invoice.invoiceNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
      governorEvidence: {
        documentNumber: invoice.invoiceNumber, currency: invoice.currency, total: invoice.total.toString(),
        terms: { invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate },
      },
    };
  }
  // Threadless, noncommercial options have their own exact source proof. Use it
  // for the existing optional outbound Governor, never infer a firm RFQ thread.
  if(message.kind==="CLARIFICATION"&&parseJson<{preliminaryOptions?:boolean}>(message.decisionJson,{}).preliminaryOptions===true){
    const checked=await(await import("../procurement/nativePreliminaryOptions")).validatePreliminaryDispatch(db,{org:message.organizationId,enquiryId:message.enquiryId,recipient:message.recipient,sender:message.senderAddress});
    if(!checked)return {ok:false,reason:"The preliminary options evidence or verified recipient changed."};
    return {ok:true,attachments:[],attachmentHashes:[],threadId:null,inReplyTo:null,references:null,html:null,governorEvidence:checked.evidence};
  }
  // Supplier messages: real binary attachments + correct thread headers.
  const verified = await verifiedSupplierDispatchAttachments({
    attachmentsJson: message.attachmentsJson,
    attachmentStorageJson: message.attachmentStorageJson,
    companyRfq: Boolean(message.batchId) && (message.kind === "RFQ_INITIAL" || message.kind === "RFQ_AMENDMENT"),
    body: message.body,
    html,
  }, readBuffer);
  if (!verified.ok) return verified;
  const { attachments, attachmentHashes } = verified;
  let threadId: string | null = null;
  let inReplyTo: string | null = null;
  let references: string | null = null;
  if (message.kind === "NEGOTIATION" && message.batchId) {
    const { verifyBatchNegotiationDispatch } = await import("./batchNegotiation");
    const batchVerification = await verifyBatchNegotiationDispatch(message, policy);
    if (!batchVerification.ok) return batchVerification;
    threadId = batchVerification.threadId;
    inReplyTo = batchVerification.inReplyTo;
    references = batchVerification.references;
  } else if (message.threadId) {
    const thread = await db.supplierThread.findUnique({
      where: { id: message.threadId },
      select: { providerThreadId: true, providerMessageId: true },
    });
    threadId = thread?.providerThreadId ?? null;
    inReplyTo = thread?.providerMessageId ?? null;
    references = inReplyTo;
  }
  return { ok: true, attachments, threadId, inReplyTo, references, html, attachmentHashes };
}

const batchSupplierDispatchHold = "The consolidated RFQ recipient is no longer eligible or does not match the queued supplier address. No email was sent; review the supplier and rebuild the draft if the contact changed.";

async function currentBatchSupplierIsEligible(
  message: DispatchMessage,
  batch: { supplierId: string; supplierEmail: string; status: string },
): Promise<boolean> {
  const supplier = await db.supplier.findFirst({
    where: { id: batch.supplierId, organizationId: message.organizationId },
    select: { status: true, isDemo: true, doNotContact: true, bouncedAt: true, email: true,
      contacts: { select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] } },
  });
  if (!supplier) return false;
  const addresses = [supplier.email, ...supplier.contacts.map(({ email }) => email)]
    .flatMap((email) => normalizeOutreachEmail(email) ?? []);
  const excluded = await db.excludedContact.findMany({ where: { organizationId: message.organizationId,
    OR: addresses.map((identifier) => ({ identifier: { equals: identifier, mode: "insensitive" } })),
  }, select: { identifier: true } });
  return consolidatedRfqSupplierIsEligible({
    queuedRecipient: message.recipient, pinnedBatchRecipient: batch.supplierEmail, batchStatus: batch.status,
    supplier, excluded: excluded.map(({ identifier }) => identifier),
    requireCanonical: message.kind === "RFQ_INITIAL" || message.kind === "RFQ_AMENDMENT",
  });
}

async function queuedCompanyRfqRecipientIsEligible(message: DispatchMessage): Promise<boolean> {
  if (!message.batchId) return true;
  const batch = await db.sourcingBatch.findFirst({
    where: { id: message.batchId, organizationId: message.organizationId },
    select: { supplierId: true, supplierEmail: true, status: true },
  });
  return Boolean(batch && await currentBatchSupplierIsEligible(message, batch));
}

async function holdSupplierDispatch(message: DispatchMessage, reason: string): Promise<void> {
  if (message.error === reason) return;
  await db.sourcingMessage.updateMany({
    where: { id: message.id, organizationId: message.organizationId, status: { in: ["QUEUED", "FAILED_SAFE"] },
      decisionJson: message.decisionJson },
    data: { error: reason },
  });
}

async function currentOutboundEvidence(message: DispatchMessage, prepared: PreparedCommercialDispatch): Promise<Record<string, unknown> | null> {
  if (prepared.governorEvidence) return prepared.governorEvidence;
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  if (message.batchId) {
    const batch = await db.sourcingBatch.findFirst({
      where: { id: message.batchId, organizationId: message.organizationId },
      select: {
        supplierId: true, supplierEmail: true, correlationToken: true, status: true,
        lines: { orderBy: { lineNo: "asc" }, select: { lineNo: true, lineRef: true, description: true, quantity: true, unit: true } },
      },
    });
    if (!batch?.lines.length || !(await currentBatchSupplierIsEligible(message, batch))) return null;

    const amendedLines = message.kind === "RFQ_AMENDMENT"
      ? await readCompanyAmendmentSnapshot(message.organizationId, message.batchId, decision, message.body) : null;
    if (message.kind === "RFQ_AMENDMENT" && !amendedLines) return null;
    return {
      correlationToken: batch.correlationToken,
      lines: amendedLines ?? batch.lines,
      referencedLines: decision.includedLines ?? null,
      // Existing dispatch checks independently validate pinned batch replies.
      amendment: message.kind === "RFQ_AMENDMENT",
    };
  }
  if (!message.threadId) return null;
  const thread = await db.supplierThread.findFirst({
    where: { id: message.threadId, enquiryId: message.enquiryId, organizationId: message.organizationId },
    select: { supplierEmail: true, correlationToken: true, lines: { orderBy: { lineNo: "asc" } } },
  });
  const recipient = normalizeOutreachEmail(message.recipient);
  if (!recipient || !thread?.lines.length || normalizeOutreachEmail(thread.supplierEmail) !== recipient) return null;
  const enquiry = await db.enquiry.findFirst({
    where: { id: message.enquiryId, organizationId: message.organizationId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true, ...rfqCustomerTermSourceSelect },
  });
  if (!enquiry) return null;
  const items = await db.enquiryItem.findMany({
    where: { enquiryId: message.enquiryId, organizationId: message.organizationId,
      id: { in: thread.lines.map((line) => line.enquiryItemId) }, retiredAt: null },
    select: { id: true, description: true, size: true, material: true, grade: true, pressureRating: true, schedule: true, standard: true },
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  const explicitLineNos = message.kind === "NEGOTIATION" ? decision.quotedLineNos :
    message.kind === "CLARIFICATION" ? decision.lineNos :
    ["RFQ_INITIAL", "RFQ_AMENDMENT"].includes(message.kind) ? decision.addedLineNos : null;
  const relevant = Array.isArray(explicitLineNos) ? new Set(explicitLineNos) : null;
  const lines = thread.lines.filter((line) => line.state !== "REMOVED" && (!relevant || relevant.has(line.lineNo)));
  if (lines.some((line) => !byId.has(line.enquiryItemId))) return null;
  if(message.kind==="NEGOTIATION"&&typeof decision.agentEventId==="string"){
    if(decision.nativeClarification){
      const checked=typeof decision.responsesOutreachGrant==="string"?await(await import("../procurement/nativeSupplierClarification")).validateNativeSupplierClarificationDispatch(db,{org:message.organizationId,enquiryId:message.enquiryId,grantId:decision.responsesOutreachGrant,kind:"NEGOTIATION",recipient:message.recipient,sender:message.senderAddress,operation:message.id,subject:message.subject??undefined,body:message.body},"queued"):null;
      if(!checked||JSON.stringify(checked.lineNos)!==JSON.stringify(lines.map(l=>l.lineNo).sort((a,b)=>a-b)))return null;
    }else{
      if(!Array.isArray(decision.agentOfferIds)||!decision.agentOfferIds.every((v):v is string=>typeof v==="string"))return null;
      const checked=await (await import("../procurement/responsesNegotiation")).verifiedProposalNegotiation(db,{org:message.organizationId,enquiryId:message.enquiryId,threadId:message.threadId,eventId:decision.agentEventId,offerIds:decision.agentOfferIds});
      if(!checked||JSON.stringify(checked.lineNos)!==JSON.stringify(lines.map(l=>l.lineNo).sort((a,b)=>a-b)))return null;
    }
  }else if (message.kind === "NEGOTIATION") {
    const valid = await db.sourcingOfferVersion.findMany({
      where: { organizationId: message.organizationId, threadId: message.threadId, enquiryId: message.enquiryId,
        enquiryItemId: { in: lines.map((line) => line.enquiryItemId) }, status: "VALID", responseStatus: "QUOTED",
        OR: [{ validityDate: null }, { validityDate: { gt: sourcingNow() } }] },
      select: { enquiryItemId: true },
    });
    const offered = new Set(valid.map((row) => row.enquiryItemId));
    if (lines.some((line) => !offered.has(line.enquiryItemId))) return null;
  }
  const removedLineNos = message.kind === "RFQ_AMENDMENT" ? thread.lines
    .filter((line) => line.state === "REMOVED").map((line) => line.lineNo) : [];
  if (!lines.length && !removedLineNos.length) return null;
  return {
    rfqReference: enquiry.publicRef, correlationToken: thread.correlationToken,
    deliveryLocation: enquiry.deliveryLocation, deliveryDate: enquiry.deliveryDate,
    requestedCurrency: currentCustomerQuoteCurrency(enquiry),
    lines: lines.map((line) => {
      const { id: _id, ...specs } = byId.get(line.enquiryItemId)!;
      return { lineNo: line.lineNo, quantity: line.requestedQty, unit: line.unit, ...specs };
    }),
    removedLineNos,
  };
}

/** Independent of the model and rollout flag: a queued RFQ may outlive a
 * re-extraction, an owner edit, or a now-invalid consolidated allocation. */
async function currentRfqLinesAreReady(message: DispatchMessage): Promise<boolean> {
  if (message.kind !== "RFQ_INITIAL" && message.kind !== "RFQ_AMENDMENT") return true;
  const { organizationId, enquiryId } = message;
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  const html = typeof decision.html === "string" ? decision.html : null;
  const select = { id: true, enquiryId: true, lineNo: true, description: true, quantity: true, unit: true,
    category: true, reviewStatus: true, retiredAt: true, missingFields: true, extractedJson: true,
    brand: true, industrialSpecJson: true, fastenerSpecJson: true, size: true, schedule: true } as const;
  if (message.batchId) {
    if (message.kind === "RFQ_AMENDMENT" && !(await readCompanyAmendmentSnapshot(organizationId, message.batchId, decision, message.body))) return false;
    const amended = Array.isArray(decision.amendedAllocationIds) ? decision.amendedAllocationIds : [];
    if (message.kind === "RFQ_AMENDMENT" && (!amended.length || amended.some((id) => typeof id !== "string"))) return false;
    const allocations = await db.sourcingBatchLineAllocation.findMany({
      where: { organizationId, batchLine: { organizationId, batchId: message.batchId },
        ...(message.kind === "RFQ_AMENDMENT" ? { id: { in: amended as string[] } } : { createdAt: { lte: message.createdAt } }) },
      select: { enquiryItemId: true, enquiryId: true, demand: { select: { enquiryId: true, enquiryItemId: true,
        organizationId: true, status: true, description: true, quantity: true } },
        batchLine: { select: { id: true, lineNo:true, description: true, specsJson: true } } },
    });
    if (!allocations.length || (message.kind === "RFQ_AMENDMENT" && allocations.length !== amended.length)) return false;
    if (!queuedRfqRequirementsMatch(message.body, html, await readCurrentRfqRequirements(db, organizationId, allocations.map(a => a.enquiryId)))) return false;
    const cityDeclaration = message.body.match(/^Delivery destination: ([^\r\n.]+)\. Please quote the delivered unit price/gm);
    if(cityDeclaration) {
      if(cityDeclaration.length !== 1 || !allocations.every(a => a.enquiryId === enquiryId)) return false;
      const src = await db.enquiry.findFirst({where:{organizationId,id:enquiryId},select:{deliveryLocation:true,...rfqCustomerTermSourceSelect}});
      const city = src && currentPublicRfqCity(src);
      if(!city || !cityDeclaration[0].startsWith("Delivery destination: " + city + ". ")) return false;
    }
    const items = await db.enquiryItem.findMany({
      where: { organizationId, id: { in: allocations.map((row) => row.enquiryItemId) } },
      select: { ...select, sourceRef: true, enquiry: { select: { extractedJson:true } } },
    });
    const byId = new Map(items.map((item) => [item.id, item]));
    let exactMembers=new Set<string>();
    if(decision.gasketRfq!==undefined){
      const batch=await db.sourcingBatch.findFirst({where:{organizationId,id:message.batchId},select:{supplierId:true}});
      if(!batch)return false;
      const byLine=new Map<number,string[]>();
      for(const a of allocations){const ids=byLine.get(a.batchLine.lineNo)??[];ids.push(a.enquiryItemId);byLine.set(a.batchLine.lineNo,ids);}
      const verified=await currentGasketRfqMembers(db,{organizationId,supplierId:batch.supplierId,recipient:message.recipient,now:sourcingNow(),
        lines:[...byLine].map(([lineNo,enquiryItemIds])=>({lineNo,enquiryItemIds})),frozen:decision.gasketRfq});
      if(!verified)return false;
      exactMembers=verified;
    }
    const variants = new Map<string, string>();
    return allocations.every((row) => {
      const item = byId.get(row.enquiryItemId);
      if (!item) return false;
      const current = normalizeDemandSpec({ ...item, verifiedBodyCatalogueIdentity: readBodyCatalogueIdentity(item,item.enquiry.extractedJson) }).variantIdentity ?? "";
      const frozen = parseJson<{ variantIdentity?: string }>(row.batchLine.specsJson, {}).variantIdentity;
      const prior = variants.get(row.batchLine.id);
      if ((frozen !== undefined && current !== frozen) || (prior !== undefined && prior !== current)) return false;
      variants.set(row.batchLine.id, current);
      return Boolean(item.enquiryId === row.enquiryId && row.demand.enquiryId === row.enquiryId &&
        row.demand.enquiryItemId === item.id && row.demand.organizationId === organizationId &&
        row.demand.status !== "CLOSED" && canUseExactGasketRfqLine(item,exactMembers) &&
        item.quantity === row.demand.quantity &&
        originalDemandIdentity(item.description) === originalDemandIdentity(row.demand.description) &&
        originalDemandIdentity(item.description) === originalDemandIdentity(row.batchLine.description));
    });
  }
  if (!message.threadId) return false;
  const source = await db.enquiry.findFirst({ where: { id: enquiryId, organizationId }, select: rfqCustomerTermSourceSelect });
  if (!source || !queuedRfqRequirementsMatch(message.body, html, currentCustomerRfqRequirements(source))) return false;
  if (queuedRfqCurrencies(message.body).length && !queuedRfqCurrencyIsSupported(message.body, source)) return false;
  const thread = await db.supplierThread.findFirst({
    where: { id: message.threadId, organizationId, enquiryId },
    select: { supplierId:true, lines: { where: { organizationId }, select: { enquiryItemId: true, lineNo: true, requestedQty: true,
      unit: true, state: true, createdAt: true } } },
  });
  if (!thread) return false;
  const added = Array.isArray(decision.addedLineNos) ? decision.addedLineNos : null;
  const removed = Array.isArray(decision.removedLineNos) ? decision.removedLineNos : [];
  const originals = thread.lines.filter((line) => added ? added.includes(line.lineNo) : line.createdAt <= message.createdAt);
  if (added && (new Set(added).size !== added.length || originals.length !== added.length)) return false;
  if (!originals.length) return message.kind === "RFQ_AMENDMENT" && removed.length > 0 &&
    removed.every((lineNo) => thread.lines.some((line) => line.lineNo === lineNo && line.state === "REMOVED"));
  const items = await db.enquiryItem.findMany({ where: { organizationId, enquiryId,
    id: { in: originals.map((line) => line.enquiryItemId) } }, select });
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const queuedSnapshot = Array.isArray(decision.rfqLineSnapshot) ? decision.rfqLineSnapshot as PlanLineEntry[] : null;
  // An amendment or recovered initial may cover previously uncovered lines.
  // Its historical frozen plan ID is provenance, not the new line snapshot.
  const useFrozen = !queuedSnapshot && !added && typeof decision.planHash === "string";
  const frozen = useFrozen ? await db.sourcingOutreachPlan.findFirst({
    where: { organizationId, enquiryId, status: "FROZEN",
      hash: String(decision.planHash) },
    select: { planJson: true },
  }) : null;
  const plan = parseJson<PlanPayload | null>(frozen?.planJson, null);
  if (useFrozen && !Array.isArray(plan?.lines)) return false;
  const rows = queuedSnapshot ?? plan?.lines;
  if (queuedSnapshot && queuedSnapshot.length !== originals.length) return false;
  // The frozen source-first quantity is an explicit policy decision, not
  // warehouse evidence. Recheck before each provider claim, including recording
  // and explicit trial grants which do not use the standing-grant validator.
  const nativeOwner=await db.appSetting.findFirst({where:{organizationId,key:"procurement.case.v2:"+enquiryId},select:{key:true}});
  if(nativeOwner){
    const company=await db.organization.findUnique({where:{id:organizationId},select:{inventoryMode:true}});
    if(company?.inventoryMode==="SOURCING_FIRST"||rows?.some(l=>l.sourceFirstDemandDigest!==undefined)){
      const current=await db.$transaction(tx=>import("../procurement/responsesAgent").then(m=>m.caseRequestSource(tx,organizationId,{enquiryId,jobId:"",workerId:"",attempt:0})));
      if(!current.data?.allowNonbindingRfq||!rows||!await sourceFirstPlanCoverage(db,{org:organizationId,enquiryId,sourceId:current.data.sourceId,sourceVersion:current.version},rows))return false;
    }
  }
  const snapshots = new Map(rows?.map((row) => [row.enquiryItemId, row]));
  const exactMembers=await currentGasketRfqMembers(db,{organizationId,supplierId:thread.supplierId,recipient:message.recipient,now:sourcingNow(),
    lines:originals.map(line=>({lineNo:line.lineNo,enquiryItemIds:[line.enquiryItemId]})),frozen:decision.gasketRfq});
  if(!exactMembers)return false;
  return originals.every((line) => {
    const item = itemsById.get(line.enquiryItemId);
    const snapshot = snapshots.get(line.enquiryItemId);
    return Boolean(item && line.state !== "REMOVED" && canUseExactGasketRfqLine(item,exactMembers) &&
      (!nativeOwner || (sourceExactCommercialQuantity(item) && ordinaryQuantityValue(line.requestedQty,line.unit))) &&
      item.lineNo === line.lineNo && item.unit === line.unit && (item.quantity ?? 0) >= line.requestedQty - 1e-8 &&
      (!rows || (snapshot && snapshot.lineNo === line.lineNo && snapshot.unit === line.unit &&
        snapshot.toSource === line.requestedQty && snapshot.quantity === item.quantity &&
        snapshot.description === rfqLineDescription(item) && (snapshot.sourceVariant === undefined ||
          snapshot.sourceVariant === (normalizeDemandSpec(item).variantIdentity ?? "")))));
  });
}

async function holdRfqForSourceReview(message: DispatchMessage): Promise<void> {
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  if (decision.rfqSourceReviewHold === true) return;
  const reason = "The queued supplier request no longer matches ready source lines. Check the source lines and draft before sending.";
  await db.sourcingMessage.updateMany({
    where: { id: message.id, organizationId: message.organizationId, status: { in: ["QUEUED", "FAILED_SAFE"] },
      decisionJson: message.decisionJson },
    data: { error: reason, decisionJson: stringifyJson({ ...decision, rfqSourceReviewHold: true }) },
  });
}

async function governorGateBeforeClaim(message: DispatchMessage, prepared: PreparedCommercialDispatch): Promise<
  { ok: true; reviewedDecision: string | null } | { ok: false }
> {
  if (!governorEnabled()) return { ok: true, reviewedDecision: null };
  const input: OutboundGovernorInput = {
    enquiryId: message.enquiryId, kind: message.kind, subject: message.subject, body: message.body,
    html: prepared.html, attachmentHashes: prepared.attachmentHashes,
    evidence: await currentOutboundEvidence(message, prepared),
  };
  const digest = outboundGovernorDigest(input);
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  const cached = decision.outboundGovernor as { digest?: string; checkedAt?: number; result?: DispatchReview } | undefined;
  const now = Date.now();
  if (cached?.digest === digest && cached.result && typeof cached.checkedAt === "number" &&
      now - cached.checkedAt < (!cached.result.ok && cached.result.retryable ? 300_000 : 3_600_000)) {
    return cached.result.ok ? { ok: true, reviewedDecision: message.decisionJson } : { ok: false };
  }

  let result = await verifyOutboundDraft(input);
  if (result.ok && !prepared.governorEvidence) {
    const latestEvidence = await currentOutboundEvidence(message, prepared);
    if (outboundGovernorDigest({ ...input, evidence: latestEvidence }) !== digest) {
      result = { ok: false, reason: "The product or supplier changed during the Governor check. Nothing was sent.", retryable: true };
    }
  }
  const reviewedDecision = stringifyJson({ ...decision, outboundGovernor: { digest, checkedAt: now, result } });
  // Updating diagnostics must never overwrite an in-flight send or change the
  // outcome of an older snapshot edited while model verification was running.
  const persisted = await db.sourcingMessage.updateMany({
    where: { id: message.id, organizationId: message.organizationId, status: message.status,
      updatedAt: message.updatedAt, decisionJson: message.decisionJson, body: message.body, subject: message.subject },
    data: {
      error: result.ok ? message.error : result.reason,
      decisionJson: reviewedDecision,
    },
  });
  if (persisted.count !== 1) return { ok: false };
  await supervise({
    organizationId: message.organizationId, subjectType: "SourcingMessage", subjectId: message.id,
    checkType: "governor.outbound_dispatch", status: result.ok ? "PASS" : "FAIL",
    inputs: { kind: message.kind, digest }, output: result,
    decision: result.ok ? "CONTINUE_EXISTING_GATES" : "HOLD_SEND",
  });
  if (!result.ok) {
    await db.sourcingEvent.create({
      data: { enquiryId: message.enquiryId, type: "message.governor_hold",
        payloadJson: stringifyJson({ messageId: message.id, kind: message.kind, reason: result.reason, retryable: result.retryable }) },
    }).catch(() => undefined);
  }
  return result.ok ? { ok: true, reviewedDecision } : { ok: false };
}

export async function dispatchPendingForEnquiry(
  enquiryId: string,
  options: { batchId?: string; exactRfqMessageIds?: readonly string[]; exactNegotiationMessageIds?: readonly string[]; exactPreliminaryMessageIds?:readonly string[]; exactReminderMessageIds?:readonly string[]; exactCommercialOperationKey?:string; recoveryOnly?: boolean; requireCompanyMode?: boolean } = {},
): Promise<{
  attempted: number;
  sent: number;
  failedSafe: number;
  uncertain: number;
  blocked: number;
  skipped: number;
}> {
  const restrictedIds = options.exactRfqMessageIds ?? options.exactNegotiationMessageIds ?? options.exactPreliminaryMessageIds ?? options.exactReminderMessageIds;
  if([options.exactRfqMessageIds,options.exactNegotiationMessageIds,options.exactPreliminaryMessageIds,options.exactReminderMessageIds,options.exactCommercialOperationKey].filter(Boolean).length>1)throw Error("Conflicting dispatch restrictions");
  if (restrictedIds && restrictedIds.length === 0) return { attempted: 0, sent: 0, failedSafe: 0, uncertain: 0, blocked: 0, skipped: 0 };
  const policyRow = await db.sourcingPolicy.findFirst();
  const policy = policyRow ? loadPolicy(policyRow) : null;
  const workspaceControls = policy ? await getWorkspaceAutomationConfig(policy.organizationId) : null;
  const messages = await db.sourcingMessage.findMany({
    where: {
      enquiryId,
      status: { in: ["QUEUED", "FAILED_SAFE", "SENDING"] },
      ...(options.batchId ? { batchId: options.batchId } : {}),
      ...(options.exactCommercialOperationKey?{operationKey:options.exactCommercialOperationKey,kind:{in:["CUSTOMER_QUOTE","CUSTOMER_PO","CUSTOMER_INVOICE"]}}:{}),
      ...(restrictedIds ? { id: { in: [...restrictedIds] }, kind: { in: options.exactPreliminaryMessageIds?["CLARIFICATION"]:options.exactNegotiationMessageIds?["NEGOTIATION"]:options.exactReminderMessageIds?["REMINDER"]:["RFQ_INITIAL", "RFQ_AMENDMENT"] } } : {}),
    },
    orderBy: { createdAt: "asc" },
  });
  let attempted = 0;
  let sent = 0;
  let failedSafe = 0;
  let uncertain = 0;
  let blocked = 0;
  let skipped = 0;

  // A commercial approval authorizes dispatch of exactly its bound operation.
  // Separately reconcile already-attempted RFQs in this enquiry from their
  // verified linked outbox. These rows never enter the dispatch worklist.
  const reconciliation = options.exactCommercialOperationKey ? [...messages,...await db.sourcingMessage.findMany({
    where:{enquiryId,status:"SENDING",kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},outboundMessageId:{not:null}},orderBy:{createdAt:"asc"},
  })] : messages;
  const rfqRecovery = await rfqDispatchRecoveryCandidates(reconciliation);
  for (const message of reconciliation) {
    if (!isRfqDispatchKind(message.kind) || !message.outboundMessageId || !rfqRecovery.has(message.outboundMessageId)) continue;
    const recovered = await recoverLinkedRfqDispatch(message);
    if (recovered === "UNCERTAIN") uncertain += 1;
    else skipped += 1;
  }

  // Preserve the existing non-RFQ recovery. RFQs use linked recovery above.
  for (const message of messages.filter((entry) => entry.status === "SENDING" && !isRfqDispatchKind(entry.kind))) {
    const outbound = message.outboundMessageId
      ? await rawDb.$queryRaw<Array<{ status: string; leaseExpiresAt: Date | null }>>`
          SELECT status, "leaseExpiresAt" FROM "OutboundMessage"
           WHERE id = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId} LIMIT 1
        `
      : [];
    const lease = outbound[0]?.leaseExpiresAt;
    let outcomeUncertain = outbound[0]?.status === "UNKNOWN";
    if (!outcomeUncertain && outbound[0]?.status === "SENDING" && lease && lease.getTime() <= Date.now()) {
      const expired = await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'UNKNOWN', "lastError" = 'Worker lease expired while sending; outcome requires reconciliation.',
               "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId}
           AND status = 'SENDING' AND "leaseExpiresAt" = ${lease} AND "leaseExpiresAt" <= now()
      `;
      if (Number(expired) > 0) {
        outcomeUncertain = true;
      } else {
        // A concurrent watchdog can have won exactly this transition. Never
        // mark a row uncertain if the provider recorded SENT in that interval.
        const latest = await rawDb.$queryRaw<Array<{ status: string }>>`
          SELECT status FROM "OutboundMessage"
           WHERE id = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId} LIMIT 1
        `;
        outcomeUncertain = latest[0]?.status === "UNKNOWN";
      }
    }
    if (!outcomeUncertain || !message.outboundMessageId) {
      skipped += 1;
      continue;
    }

    // Pin the linked ledger state at the source update boundary as well: if
    // an operator has already resolved it, do not overwrite that decision.
    const updated = await rawDb.$executeRaw`
      UPDATE "SourcingMessage" AS sm
         SET status = 'UNCERTAIN', error = 'Delivery was not confirmed; reconcile before resending.', "updatedAt" = now()
       WHERE sm.id = ${message.id} AND sm."organizationId" = ${message.organizationId}
         AND sm.status = 'SENDING' AND sm."outboundMessageId" = ${message.outboundMessageId}
         AND EXISTS (SELECT 1 FROM "OutboundMessage" AS om
          WHERE om.id = sm."outboundMessageId" AND om."organizationId" = sm."organizationId" AND om.status = 'UNKNOWN')
    `;
    if (Number(updated) === 0) {
      skipped += 1;
      continue;
    }
    await db.sourcingEvent.create({
      data: {
        enquiryId,
        type: "message.uncertain",
        payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: "lease_expired" }),
      },
    });
    uncertain += 1;
  }

  if (options.recoveryOnly) return { attempted, sent, failedSafe, uncertain, blocked, skipped };

  for (const message of messages) {
    if (!["QUEUED", "FAILED_SAFE"].includes(message.status) ||
        (isRfqDispatchKind(message.kind) && message.outboundMessageId && rfqRecovery.has(message.outboundMessageId))) continue;
    if (message.status === "FAILED_SAFE" && isOutlookDailyQuotaRejection(message.error)) {
      // No reliable reset time is known. The owner can explicitly retry
      // via the existing FAILED_SAFE action after confirming the mailbox.
      blocked += 1;
      continue;
    }
    const needsCompanyMode = options.requireCompanyMode || (Boolean(message.batchId) && isRfqDispatchKind(message.kind));
    if (!policy || policy.pausedAt || (needsCompanyMode && !isCompanyRoundMode(policy))) {
      blocked += 1;
      continue;
    }
    const heldGrant=parseJson<{responsesOutreachGrant?:string}>(message.decisionJson,{}).responsesOutreachGrant;
    const nativeClarification=message.kind==="NEGOTIATION"&&!!parseJson<{nativeClarification?:unknown}>(message.decisionJson,{}).nativeClarification;
    if(nativeClarification&&(!options.exactNegotiationMessageIds?.includes(message.id)||message.status!=="QUEUED"||!heldGrant||!await(await import("../procurement/nativeSupplierClarification")).validateNativeSupplierClarificationDispatch(db,{org:message.organizationId,enquiryId,grantId:heldGrant,kind:"NEGOTIATION",recipient:message.recipient,sender:message.senderAddress,operation:message.id,subject:message.subject??undefined,body:message.body},"queued"))){blocked++;continue;}
    if(message.kind==="CLARIFICATION"&&(!options.exactPreliminaryMessageIds?.includes(message.id)||!heldGrant||!heldGrant.startsWith("durable-options:"))){blocked++;continue;}
    // Only the native selected one-shot reminder operation reaches delivery.
    // Generic dispatch/recovery and historical queued reminders stay parked.
    if(message.kind==="REMINDER"&&(!options.exactReminderMessageIds?.includes(message.id)||message.status!=="QUEUED"||!heldGrant||!await(await import("../procurement/nativeSupplierReminder")).validateNativeReminderDispatch(db,{org:message.organizationId,enquiryId,grantId:heldGrant,kind:"REMINDER",recipient:message.recipient,sender:message.senderAddress,operation:message.id,subject:message.subject??undefined,body:message.body},"queued"))){blocked++;continue;}
    const controlled=!["CUSTOMER_QUOTE","CUSTOMER_PO","CUSTOMER_INVOICE"].includes(message.kind)&&(!!heldGrant||await (await import("../procurement/ownership")).isResponsesOwned(enquiryId));
    if(controlled&&(!heldGrant||await (await import("../procurement/outreachGrant")).currentOutreachGrant(db,message.organizationId,enquiryId,message.kind,message.recipient,message.senderAddress)!==heldGrant)){blocked++;continue;}
    const ownerWorkflow = isOwnerApprovalWorkflow(policy);
    const isCommercialKind = ["CUSTOMER_QUOTE", "CUSTOMER_PO", "CUSTOMER_INVOICE"].includes(message.kind);
    const messagePermission: PermissionDecision =
      isCommercialKind && ownerWorkflow
        ? policy && !policy.pausedAt
          ? { allowed: true }
          : { allowed: false, reason: "Sourcing automation is paused." }
        : message.kind === "NEGOTIATION"
          ? negotiationPermission(policy)
          : message.kind === "REMINDER"
            ? followUpPermission(policy)
            : message.kind === "CUSTOMER_QUOTE"
              ? customerQuotingPermission(policy)
              : message.kind === "CUSTOMER_PO"
                ? purchasingPermission(policy)
                : message.kind === "CUSTOMER_INVOICE"
                  ? customerQuotingPermission(policy)
                  : outreachPermission(policy);
    const workspaceDispatchDecision =
      !isCommercialKind && workspaceControls
        ? evaluateWorkspaceDispatchMode(workspaceControls, message.kind)
        : { allowed: true };
    const effectivePermission: PermissionDecision = !workspaceDispatchDecision.allowed
      ? workspaceDispatchDecision
      : messagePermission;
    if (!effectivePermission.allowed) {
      blocked += 1;
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.blocked_permission",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: effectivePermission.reason }),
        },
      }).catch(() => undefined);
      continue;
    }
    // Customer and purchase-order messages do not belong to a supplier
    // sourcing thread and have their own authority checks inside the kind
    // permission above.
    // Re-check supplier eligibility and suppression at send time. This catches
    // a supplier paused, bounced or marked do-not-contact after the draft.
    if (message.threadId) {
      const thread = await db.supplierThread.findUnique({
        where: { id: message.threadId },
        select: { supplierId: true, supplierEmail: true },
      });
      if (thread) {
        const supplier = await db.supplier.findUnique({
          where: { id: thread.supplierId },
          select: { status: true, doNotContact: true, bouncedAt: true, email: true, isDemo: true, notes: true, name: true, identityStatus: true, contacts: { select: { email: true }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] } },
        });
        const sourceRows = await db.sourcingCandidateEvidence.findMany({
          where: {
            enquiryId, supplierId: thread.supplierId, qualified: true,
            source: { in: ["SEARCH", "SEARCH_CACHE", "INTERNAL_CATALOG", "MANUAL_EVIDENCE"] },
          },
          select: { source: true, evidenceJson: true },
          take: 100,
        });
        // PRIOR_QUOTE also contains REQUESTED/SENT placeholders; they never
        // override buyer-only web evidence. A trusted catalogue or manually
        // recorded capability of a verified vendor can independently qualify.
        const hasTrustedLocalEvidence = sourceRows.some((row) => row.source === "INTERNAL_CATALOG" ||
          (row.source === "MANUAL_EVIDENCE" && supplier?.identityStatus === "VERIFIED"));
        const webRows = sourceRows.filter((row) => row.source === "SEARCH" || row.source === "SEARCH_CACHE");
        const buyerEvidenceOnly = !hasTrustedLocalEvidence && webRows.length > 0 && webRows.every((row) => {
          const proof = parseJson<CapabilityEvidence>(row.evidenceJson, {});
          return supplierSourcePurpose(proof.sourceUrl, proof.capabilityText) !== "OTHER";
        });
        const excluded = await db.excludedContact.findMany({ select: { identifier: true } });
        const emails = [supplier?.email, ...(supplier?.contacts ?? []).map((contact) => contact.email)]
          .filter((email): email is string => Boolean(email))
          .map((email) => email.trim().toLowerCase());
        const excludedSet = new Set(excluded.map((row) => row.identifier.trim().toLowerCase()));
        if (
          !supplier || buyerEvidenceOnly ||
          !["ACTIVE", "UNVERIFIED"].includes(supplier.status) || supplier.isDemo ||
          /sample|test only|do not use/i.test(supplier.name + " " + (supplier.notes ?? "")) ||
          supplier.doNotContact ||
          supplier.bouncedAt ||
          emails.length === 0 ||
          emails.some((email) => excludedSet.has(email)) ||
          supplierOutreachAddress(supplier.email, supplier.contacts) !== normalizeOutreachEmail(thread.supplierEmail)
        ) {
          const reason = buyerEvidenceOnly ? "Only buyer procurement or ambiguous notices support this recipient; no supplier capability verified." : "Supplier is no longer eligible at send time (blocked, bounced, do-not-contact, excluded or contact changed).";
          const decisionJson = stringifyJson({
            ...parseJson<Record<string, unknown>>(message.decisionJson, {}),
            cancelledAtSend: buyerEvidenceOnly ? "buyer_source" : "supplier_ineligible",
          });
          if (isRfqDispatchKind(message.kind)) {
            if (!await cancelLinkedRfqBeforeClaim(message, reason, decisionJson)) {
              skipped += 1;
              continue;
            }
          } else {
            await db.sourcingMessage.update({
              where: { id: message.id },
              data: { status:"CANCELLED", error:reason, decisionJson },
            });
            if (message.outboundMessageId) await rawDb.$executeRaw`
              UPDATE "OutboundMessage"
                 SET status = 'CANCELLED', "lastError" = 'Supplier ineligible at send time', "updatedAt" = now()
               WHERE id = ${message.outboundMessageId} AND status IN ('PENDING', 'FAILED_SAFE')
            `;
          }
          await db.sourcingEvent.create({
            data: {
              enquiryId,
              type: "message.cancelled_ineligible",
              payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey }),
            },
          });
          skipped += 1;
          continue;
        }
      }
    }

    const isRfq = message.kind === "RFQ_INITIAL" || message.kind === "RFQ_AMENDMENT";
    if (isRfq && message.batchId && governorEnabled() && !(await queuedCompanyRfqRecipientIsEligible(message))) {
      await cancelIneligibleCompanyRfqBeforeClaim(message, batchSupplierDispatchHold);
      blocked += 1;
      continue;
    }
    if (isRfq && governorEnabled() && !(await currentRfqLinesAreReady(message))) {
      await holdRfqForSourceReview(message);
      blocked += 1;
      continue;
    }
    const prepared = await prepareCommercialDispatch(message, policy);
    if (!prepared.ok) {
      blocked += 1;
      if (prepared.supplierSafetyHold) {
        await holdSupplierDispatch(message, prepared.reason);
        continue;
      }
      if (isRfq) {
        if (!await cancelLinkedRfqBeforeClaim(message, prepared.reason.slice(0, 500))) continue;
      } else if (prepared.reason===changedCommercialRecipient&&message.outboundMessageId&&["CUSTOMER_QUOTE","CUSTOMER_PO","CUSTOMER_INVOICE"].includes(message.kind)) {
        // Early stale-recipient refusal is also a linked outbox cancellation.
        // Recheck under the same enquiry lock, never rewrite an attempted,
        // unknown or sent ledger (uncertain delivery still needs reconciliation).
        const cancelled=await db.$transaction(async tx=>{
          await lockCommercialEnquiry(tx,message.enquiryId);
          const exact={id:message.id,organizationId:message.organizationId,enquiryId:message.enquiryId,operationKey:message.operationKey,outboundMessageId:message.outboundMessageId,decisionJson:message.decisionJson,recipient:message.recipient,status:{in:["QUEUED","FAILED_SAFE"]}};
          if(!await tx.sourcingMessage.findFirst({where:exact,select:{id:true}}))return false;
          const id=parseJson<{relatedId?:string}>(message.decisionJson,{}).relatedId;
          if(!id)return false;
          const org=message.organizationId;
          const current=message.kind==="CUSTOMER_QUOTE"?(await tx.customerQuotation.findFirst({where:{id,organizationId:org,enquiryId:message.enquiryId},select:{customerEmail:true}}))?.customerEmail:
            message.kind==="CUSTOMER_PO"?(await tx.purchaseOrder.findFirst({where:{id,organizationId:org,salesOrder:{enquiryId:message.enquiryId}},select:{supplier:{select:{email:true}}}}))?.supplier.email:
            (await tx.customerInvoice.findFirst({where:{id,organizationId:org,salesOrder:{enquiryId:message.enquiryId}},select:{salesOrder:{select:{customerEmail:true}}}}))?.salesOrder.customerEmail;
          if(matchesCommercialRecipient(message.recipient,current))return false;
          const ledger=await tx.outboundMessage.updateMany({where:{id:message.outboundMessageId!,organizationId:org,operationKey:message.operationKey,recipient:message.recipient,relatedType:"Enquiry",relatedId:message.enquiryId,status:"PENDING",attempts:0,claimToken:null,claimedAt:null,leaseExpiresAt:null,providerMessageId:null,providerThreadId:null,sentAt:null},data:{status:"CANCELLED",lastError:changedCommercialRecipient}});
          if(ledger.count!==1)return false;
          if((await tx.sourcingMessage.updateMany({where:exact,data:{status:"CANCELLED",error:changedCommercialRecipient}})).count!==1)throw Error("COMMERCIAL_STALE_RECIPIENT_SOURCE_CHANGED");
          return true;
        });
        if(!cancelled)continue;
      } else {
        await db.sourcingMessage.update({
          where: { id: message.id },
          data: { status: "CANCELLED", error: prepared.reason.slice(0, 500) },
        });
      }
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.blocked_approval",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: prepared.reason }),
        },
      }).catch(() => undefined);
      await supervise({
        organizationId: message.organizationId,
        subjectType: "SourcingMessage",
        subjectId: message.id,
        checkType: "approval.blocked_dispatch",
        status: "FAIL",
        inputs: { kind: message.kind, operationKey: message.operationKey },
        output: { blocked: true, reason: prepared.reason },
        decision: "BLOCK_SEND",
      });
      continue;
    }
    const governance = await governorGateBeforeClaim(message, prepared);
    if (!governance.ok) {
      if (isRfq && message.batchId) {
        // Recipient revocation can make Governor's re-read fail before the
        // normal post-review recipient gate. Use the persisted decision, not
        // the stale pre-review object, and never cancel an unrelated hold.
        const current = await db.sourcingMessage.findFirst({
          where: { id: message.id, organizationId: message.organizationId, enquiryId: message.enquiryId,
            batchId: message.batchId, operationKey: message.operationKey, kind: message.kind,
            status: { in: ["QUEUED", "FAILED_SAFE"] } },
        });
        if (current && !(await queuedCompanyRfqRecipientIsEligible(current))) {
          await cancelIneligibleCompanyRfqBeforeClaim(current, batchSupplierDispatchHold);
        }
      }
      blocked += 1;
      continue;
    }
    const reviewedMessage = governance.reviewedDecision ? { ...message, decisionJson: governance.reviewedDecision } : message;
    // Check current supplier and pinned address after any slow model review;
    // this independently covers the threadless company-round RFQ path.
    if (isRfq && reviewedMessage.batchId && !(await queuedCompanyRfqRecipientIsEligible(reviewedMessage))) {
      await cancelIneligibleCompanyRfqBeforeClaim(reviewedMessage, batchSupplierDispatchHold);
      blocked += 1;
      continue;
    }
    // Always refresh current source rows at the claim boundary, even with
    // the model disabled. The claim also compares the queued text/metadata.
    if (isRfq && !(await currentRfqLinesAreReady(reviewedMessage))) {
      await holdRfqForSourceReview(reviewedMessage);
      blocked += 1;
      continue;
    }
    if(nativeClarification&&(!heldGrant||!await(await import("../procurement/nativeSupplierClarification")).validateNativeSupplierClarificationDispatch(db,{org:message.organizationId,enquiryId,grantId:heldGrant,kind:"NEGOTIATION",recipient:message.recipient,sender:message.senderAddress,operation:message.id,subject:message.subject??undefined,body:message.body},"queued"))){blocked++;continue;}
    const rfqClaim = isRfq ? await claimLinkedRfqDispatch(reviewedMessage,prepared.attachmentHashes) : null;
    const claim = isRfq ? { ok: Boolean(rfqClaim) } : isCommercialKind
      ? await claimCommercialDispatch(reviewedMessage, prepared, ownerWorkflow, governance.reviewedDecision !== null)
      : { ok: await claimOutboundMessage(reviewedMessage, rawDb, governance.reviewedDecision !== null) };
    if (!claim.ok) {
      if ("reason" in claim && claim.reason) blocked += 1;
      else skipped += 1;
      continue;
    }
    attempted += 1;
    if (!isCommercialKind && !isRfq) {
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "SENDING", error: null },
      });
    }
    let outcome;
    try {
      const mailboxRole = (message.mailboxRole as "SALES" | "PROCUREMENT" | null) ?? mailboxRoleForOutboundKind(message.kind);
      const senderAddress = message.senderAddress ?? (await mailboxSenderForRole(mailboxRole));
      outcome = nativeClarification&&(!heldGrant||!await(await import("../procurement/nativeSupplierClarification")).validateNativeSupplierClarificationDispatch(db,{org:message.organizationId,enquiryId,grantId:heldGrant,kind:"NEGOTIATION",recipient:message.recipient,sender:senderAddress,operation:message.id,subject:message.subject??undefined,body:message.body,providerThreadId:prepared.threadId,inReplyTo:prepared.inReplyTo,references:prepared.references},"sending"))?{outcome:"FAILED_SAFE" as const,error:"Current supplier clarification authority changed; no delivery attempted."}:await deliverThroughTransport({
        ...(controlled&&heldGrant!=="recording"?{responsesGrant:{id:heldGrant!,org:message.organizationId,enquiryId,operation:message.id}}:{}),
        to: message.recipient,
        subject: message.subject ?? "",
        text: message.body,
        attachments: prepared.attachments,
        threadId: prepared.threadId,
        inReplyTo: prepared.inReplyTo,
        references: prepared.references,
        html: prepared.html,
        kind: message.kind,
        mailboxRole,
        from: senderAddress,
      });
    } catch (error) {
      // A thrown transport error before recording is ambiguous. We cannot prove
      // the provider did not accept it, so it is treated as UNCERTAIN.
      outcome = {
        outcome: "UNKNOWN" as const,
        error: error instanceof Error ? error.message : "Transport threw an unknown error.",
      };
    }
    if (rfqClaim) {
      const finalized = await finalizeLinkedRfqDispatch(reviewedMessage, rfqClaim, outcome, prepared);
      if (!finalized) skipped += 1;
      else if (outcome.outcome === "SENT") sent += 1;
      else if (outcome.outcome === "FAILED_SAFE") failedSafe += 1;
      else uncertain += 1;
      continue;
    }
    if (outcome.outcome === "SENT") {
      const sentAt = sourcingNow();
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'SENT', "providerMessageId" = ${outcome.providerMessageId ?? null},
               "providerThreadId" = ${outcome.providerThreadId ?? null}, "sentAt" = (${sentAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
               "lastError" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: {
          status: "SENT",
          sentAt,
          providerMessageId: outcome.providerMessageId ?? null,
          providerThreadId: outcome.providerThreadId ?? null,
          error: null,
          decisionJson: stringifyJson({
            ...parseJson<Record<string, unknown>>(message.decisionJson, {}),
            providerDetail: outcome.detail ?? null,
            providerSimulated: outcome.simulated === true,
            sentAt: sentAt.toISOString(),
            attachmentHashes: prepared.attachmentHashes,
            threadIdUsed: prepared.threadId,
            inReplyToUsed: prepared.inReplyTo,
          }),
        },
      });
      if (message.batchId) {
        await db.sourcingBatch.updateMany({
          where: { id: message.batchId, status: { in: ["DRAFT", "QUEUED"] } },
          data: { status: "SENT", sentAt },
        });
      }
      if (message.threadId) {
        const existingThread = await db.supplierThread.findUnique({
          where: { id: message.threadId },
          select: { firstSentAt: true, status: true },
        });
        // Sending a negotiation keeps the thread in NEGOTIATING until the
        // supplier replies; sending a clarification or reminder must not erase
        // an already RESPONDED status. Only fresh outreach waits for a reply.
        const nextStatus =
          message.kind === "NEGOTIATION"
            ? "NEGOTIATING"
            : ["RFQ_INITIAL", "RFQ_AMENDMENT", "REMINDER"].includes(message.kind)
              ? "AWAITING"
              : existingThread?.status ?? "AWAITING";
        const thread = await db.supplierThread.update({
          where: { id: message.threadId },
          data: {
            firstSentAt: existingThread?.firstSentAt ?? sentAt,
            subject: message.subject,
            providerThreadId: outcome.providerThreadId ?? undefined,
            providerMessageId: outcome.providerMessageId ?? null,
            status: nextStatus,
          },
        });
        await db.supplierQuote.updateMany({
          where: { sourcingThreadId: thread.id, status: { in: ["REQUESTED", "DRAFT"] } },
          data: {
            status: "SENT",
            sentAt,
            providerThreadId: outcome.providerThreadId ?? null,
            providerMessageId: outcome.providerMessageId ?? null,
          },
        });
      }
      const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
      const relatedId = typeof decision.relatedId === "string" ? decision.relatedId : null;
      if (message.kind === "CUSTOMER_QUOTE" && relatedId) {
        await db.customerQuotation.updateMany({
          where: { id: relatedId, status: { in: ["APPROVED", "SENT"] } },
          data: {
            status: "SENT",
            sentAt,
            sentChannel: outcome.simulated ? "DEMO" : "EMAIL",
            sentTo: message.recipient,
            providerMessageId: outcome.providerMessageId ?? null,
            providerThreadId: outcome.providerThreadId ?? null,
            sendError: null,
          },
        });
        const quote = await db.customerQuotation.findUnique({ where: { id: relatedId }, select: { enquiryId: true } });
        if (quote) await db.enquiry.update({ where: { id: quote.enquiryId }, data: { status: "QUOTED" } });
      }
      if (message.kind === "CUSTOMER_PO" && relatedId) {
        await db.$transaction(async tx=>{
          const delivery={status:"SENT",sentAt,sentChannel:outcome.simulated?"DEMO":"EMAIL",sentTo:message.recipient,sentSubject:message.subject,providerMessageId:outcome.providerMessageId??null,providerThreadId:outcome.providerThreadId??null,lastError:null};
          if(prepared.issuedShipmentAuthority&&prepared.approval){
            // Provider acceptance is already recorded; preserve the exact approved
            // snapshot and send receipt once, together with PO status. Never rebuild
            // changed source or replace the first historical receipt on replay.
            const issued={kind:"NATIVE_SUPPLIER_SHIPMENT_ISSUED_V1",authority:prepared.issuedShipmentAuthority,approvalId:prepared.approval.id,contentHash:prepared.approval.hash,attachments:prepared.attachmentHashes,recipient:message.recipient,sender:message.senderAddress,subject:message.subject,sentAt:sentAt.toISOString(),providerMessageId:outcome.providerMessageId??null,providerThreadId:outcome.providerThreadId??null};
            await tx.purchaseOrder.updateMany({where:{organizationId:message.organizationId,id:relatedId,status:{in:["APPROVED","SENT"]},sentDocumentJson:null},data:{...delivery,sentDocumentJson:JSON.stringify(issued)}});
          }else await tx.purchaseOrder.updateMany({where:{id:relatedId,status:{in:["APPROVED","SENT"]}},data:delivery});
        });
        await recordPurchasePriceHistory({ organizationId: message.organizationId, purchaseOrderId: relatedId }).catch(() => undefined);
      }
      if (message.kind === "CUSTOMER_INVOICE" && relatedId) {
        await db.$transaction(async (tx) => {
          const delivery = {
            sentAt,
            sentTo: message.recipient,
            providerMessageId: outcome.providerMessageId ?? null,
          };
          const issued = await tx.customerInvoice.updateMany({
            where: { id: relatedId, status: "AWAITING_APPROVAL" },
            data: { ...delivery, status: "ISSUED", issuedAt: sentAt },
          });
          if (!issued.count) {
            await tx.customerInvoice.updateMany({ where: { id: relatedId }, data: delivery });
          } else {
            const invoice = await tx.customerInvoice.findUnique({ where: { id: relatedId }, select: { salesOrderId: true } });
            if (invoice) await refreshSalesOrderStatus(tx, invoice.salesOrderId, {});
          }
        });
      }
      sent += 1;
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.sent",
          payloadJson: stringifyJson({
            messageId: message.id,
            operationKey: message.operationKey,
            kind: message.kind,
            threadId: message.threadId,
            providerMessageId: outcome.providerMessageId ?? null,
          }),
        },
      });
    } else if (outcome.outcome === "FAILED_SAFE") {
      const retryDelay = outcome.retryAfterMs == null ? 0 : Math.max(0, Math.min(60_000, outcome.retryAfterMs));
      const nextAttemptAt = isOutlookDailyQuotaRejection(outcome.error) ? null : new Date(nowWithClock().getTime() + retryDelay);
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'FAILED_SAFE', "lastError" = ${outcome.error}, "nextAttemptAt" = ${nextAttemptAt},
               "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "FAILED_SAFE", error: outcome.error },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.failed_safe",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, error: outcome.error }),
        },
      });
      failedSafe += 1;
    } else {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'UNKNOWN', "lastError" = ${outcome.error}, "claimToken" = NULL,
               "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "UNCERTAIN", error: outcome.error },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.uncertain",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, error: outcome.error }),
        },
      });
      uncertain += 1;
    }
  }
  return { attempted, sent, failedSafe, uncertain, blocked, skipped };
}

function nowWithClock(): Date {
  return sourcingNow();
}

async function claimCommercialDispatch(
  message: NonNullable<Awaited<ReturnType<typeof db.sourcingMessage.findFirst>>>,
  prepared: PreparedCommercialDispatch,
  ownerWorkflow: boolean,
  governorReviewed: boolean,
): Promise<{ ok: boolean; reason?: string }> {
  return db.$transaction(async (tx) => {
    // PDF generation and the provider call stay outside the transaction.
    if(prepared.issuedShipmentAuthority){await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${message.organizationId} FOR UPDATE`;await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${message.organizationId} FOR UPDATE`;}
    await lockCommercialEnquiry(tx, message.enquiryId);
    const current = await tx.sourcingMessage.findUnique({
      where: { id: message.id },
      select: { status: true, decisionJson: true, recipient: true },
    });
    if (!current || !["QUEUED", "FAILED_SAFE"].includes(current.status)) return { ok: false };
    if (current.decisionJson !== message.decisionJson || current.recipient !== message.recipient) return { ok: false };

    let reason: string | undefined;
    const decision = parseJson<{ planId?: string; relatedId?: string }>(current.decisionJson, {});
    // Recheck the authoritative recipient after PDF generation and Governor review.
    const documentId = typeof decision.relatedId === "string" ? decision.relatedId : null;
    // Current exact native ownership is required again under the final lock.
    // A retired or revoked case is held without rewriting its historical receipt.
    if(documentId&&(message.kind==="CUSTOMER_QUOTE"||message.kind==="CUSTOMER_PO")){
      const nativeBlock=await (await import("../procurement/nativeApprovalGate")).nativeApprovalBlock(tx,{organizationId:message.organizationId,type:message.kind==="CUSTOMER_QUOTE"?"CUSTOMER_QUOTATION":"SUPPLIER_PO",entityId:documentId,stage:"SEND"});
      if(nativeBlock)return {ok:false,reason:nativeBlock};
    }
    let liveRecipient: string | null | undefined;
    let offerIds: (string | null)[] = [];
    let quoteId:string|undefined;
    if (documentId && message.kind === "CUSTOMER_QUOTE") {
      const quote = await tx.customerQuotation.findUnique({ where: { id: documentId }, select: {
        customerEmail: true, items: { select: { supplierOfferId: true, procureQuantity: true } },
      } });
      liveRecipient = quote?.customerEmail;
      if(quote)reason=(await (await import("../procurement/stockDraftEvidence")).stockQuoteBlock(tx,message.organizationId,message.enquiryId,documentId))??undefined;
      if (quote) {offerIds = procurementOfferIds(quote.items);quoteId=documentId;}
    } else if (documentId && message.kind === "CUSTOMER_PO") {
      const po = await tx.purchaseOrder.findUnique({ where: { id: documentId }, select: {
        supplier: { select: { email: true } }, lines: { select: { supplierOfferId: true } },salesOrder:{select:{quotationId:true}},
      } });
      liveRecipient = po?.supplier.email;
      if(po)reason=(await(await import("../procurement/partnerPurchase")).partnerPurchaseBlock(tx,message.organizationId,message.enquiryId,documentId))??undefined;
      if (po) {offerIds = po.lines.map(line => line.supplierOfferId);quoteId=po.salesOrder.quotationId;}
    } else if (documentId) {
      liveRecipient = (await tx.customerInvoice.findUnique({ where: { id: documentId },
        select: { salesOrder: { select: { customerEmail: true } } } }))?.salesOrder.customerEmail;
    }
    if (!matchesCommercialRecipient(message.recipient, liveRecipient)) reason = changedCommercialRecipient;
    if (!reason && offerIds.length) {
      reason = (await commercialProposalBlock(tx, { organizationId: message.organizationId, enquiryId: message.enquiryId,
        ownerWorkflow, offerIds,quoteId })) ?? undefined;
    }
    if (!reason && typeof decision.planId === "string" && message.kind !== "CUSTOMER_INVOICE") {
      const plan = await tx.sourcingAllocationPlan.findFirst({
        where: { enquiryId: message.enquiryId },
        orderBy: { version: "desc" },
        select: { id: true, status: true },
      });
      if (!plan || plan.id !== decision.planId || plan.status !== "RELEASED") {
        reason = "The sourcing plan changed before sending. Review the current draft and approve again.";
      }
    }
    if (!reason && (ownerWorkflow || prepared.requireBoundApproval)) {
      const preparedApproval = prepared.approval;
      const currentApproval = preparedApproval?.id
        ? await tx.approval.findFirst({
            where: { type: preparedApproval.type, entityId: preparedApproval.entityId },
            orderBy: { createdAt: "desc" },
          })
        : null;
      if (!preparedApproval || !currentApproval ||
          currentApproval.id !== preparedApproval.id || currentApproval.contentHash !== preparedApproval.hash ||
          currentApproval.status !== "APPROVED" || currentApproval.invalidatedAt ||
          (currentApproval.expiresAt && currentApproval.expiresAt.getTime() < sourcingNow().getTime())) {
        reason = "The commercial approval changed before sending. Review the current draft and approve again.";
      }
    }
    if (reason) {
      await tx.sourcingMessage.update({ where: { id: message.id }, data: { status: "CANCELLED", error: reason } });
      if (message.outboundMessageId) {
        await tx.outboundMessage.updateMany({
          where: { id: message.outboundMessageId, status: { in: ["PENDING", "FAILED_SAFE"] } },
          data: { status: "CANCELLED", lastError: reason },
        });
      }
      return { ok: false, reason };
    }
    if (!(await claimOutboundMessage(message, tx, governorReviewed))) return { ok: false };
    await tx.sourcingMessage.update({ where: { id: message.id }, data: { status: "SENDING", error: null } });
    return { ok: true };
  });
}

async function claimOutboundMessage(
  message: Pick<DispatchMessage, "id" | "organizationId" | "outboundMessageId" | "decisionJson" | "subject" | "body" | "recipient">,
  client: Pick<Prisma.TransactionClient, "$queryRaw"> = rawDb,
  governorReviewed = false,
): Promise<boolean> {
  if (!message.outboundMessageId) return false;
  const claimToken = randomUUID();
  const lease = new Date(Date.now() + 90_000);
  const rows = await client.$queryRaw<Array<{ id: string }>>`
    UPDATE "OutboundMessage"
       SET status = 'SENDING', attempts = attempts + 1, "claimToken" = ${claimToken},
           "claimedAt" = now(), "leaseExpiresAt" = ${lease}, "updatedAt" = now()
     WHERE id = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId}
       AND (status = 'PENDING'
            OR (status = 'FAILED_SAFE' AND attempts < "maxAttempts"
                AND COALESCE("lastError", '') !~* ${OUTLOOK_DAILY_QUOTA_ERROR_PATTERN}
                AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now())))
       AND (NOT ${governorReviewed} OR EXISTS (
         SELECT 1 FROM "SourcingMessage" sm
          WHERE sm.id = ${message.id} AND sm."organizationId" = ${message.organizationId}
            AND sm."outboundMessageId" = ${message.outboundMessageId}
            AND sm.status IN ('QUEUED', 'FAILED_SAFE')
            AND sm."decisionJson" = ${message.decisionJson}
            AND sm.subject IS NOT DISTINCT FROM ${message.subject}
            AND sm.body = ${message.body} AND sm.recipient = ${message.recipient}
       ))
     RETURNING id
  `;
  return rows.length === 1;
}

/**
 * Manual reconciliation for an UNCERTAIN outbound message. This is the only
 * path that can resolve an uncertain provider outcome, and it records the
 * operator decision in the audit log.
 */
export async function reconcileUncertainSourcingMessage(input: {
  messageId: string;
  resolution: "CONFIRMED_SENT" | "CONFIRMED_NOT_SENT";
  actorLabel: string;
  actorId?: string | null;
  note?: string;
}): Promise<{ status: string }> {
  const message = await db.sourcingMessage.findUnique({ where: { id: input.messageId } });
  if (!message) throw new Error("Sourcing message not found.");
  if (message.status !== "UNCERTAIN") throw new Error("Only UNCERTAIN messages can be reconciled.");
  const now = sourcingNow();
  if (isRfqDispatchKind(message.kind)) {
    if (!await reconcileLinkedRfqAfterOperatorCheck(message, input.resolution)) {
      throw new Error("The supplier request changed before reconciliation. Open the current message before retrying.");
    }
  } else if (input.resolution === "CONFIRMED_SENT") {
    if (message.outboundMessageId) {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'SENT', "reconciledAt" = now(), "lastError" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND status = 'UNKNOWN'
      `;
    }
    await db.sourcingMessage.update({
      where: { id: message.id },
      data: { status: "SENT", sentAt: now, error: null },
    });
  } else {
    // Confirmed not sent: quarantine it as CANCELLED rather than automatically
    // retrying. An owner can create a fresh draft if still desired.
    if (message.outboundMessageId) {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'CANCELLED', "reconciledAt" = now(), "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND status = 'UNKNOWN'
      `;
    }
    await db.sourcingMessage.update({
      where: { id: message.id },
      data: { status: "CANCELLED", error: "Operator confirmed the provider did not send this message." },
    });
  }
  await writeAudit({
    action: "sourcing_message.reconciled",
    entityType: "SourcingMessage",
    entityId: message.id,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel,
    meta: { resolution: input.resolution, note: input.note ?? null, operationKey: message.operationKey },
  });
  await db.sourcingEvent.create({
    data: {
      enquiryId: message.enquiryId,
      type: "message.reconciled",
      payloadJson: stringifyJson({ messageId: message.id, resolution: input.resolution, actor: input.actorLabel }),
    },
  });
  return { status: input.resolution === "CONFIRMED_SENT" ? "SENT" : "CANCELLED" };
}

export async function retryFailedSafeMessage(input: {
  messageId: string;
  actorLabel: string;
  actorId?: string | null;
}): Promise<{ requeued: boolean; reason?: string }> {
  const message = await db.sourcingMessage.findUnique({ where: { id: input.messageId } });
  if (!message) throw new Error("Sourcing message not found.");
  if (message.status !== "FAILED_SAFE") return { requeued: false, reason: "Only FAILED_SAFE messages can be requeued." };
  if (!message.outboundMessageId) return { requeued: false, reason: "No outbound ledger row." };
  if (isRfqDispatchKind(message.kind)) {
    if (!await requeueLinkedRfqAfterOwnerRetry(message)) {
      return { requeued: false, reason: "Retry limit reached or the linked supplier request changed." };
    }
  } else {
    const rows = await rawDb.$queryRaw<Array<{ id: string }>>`
      UPDATE "OutboundMessage"
         SET status = 'PENDING', "nextAttemptAt" = now(), "lastError" = NULL, "updatedAt" = now()
       WHERE id = ${message.outboundMessageId} AND status = 'FAILED_SAFE' AND attempts < "maxAttempts"
       RETURNING id
    `;
    if (rows.length === 0) return { requeued: false, reason: "Retry limit reached or message is not FAILED_SAFE." };
    await db.sourcingMessage.update({
      where: { id: message.id },
      data: { status: "QUEUED", error: null },
    });
  }
  await writeAudit({
    action: "sourcing_message.requeued",
    entityType: "SourcingMessage",
    entityId: message.id,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel,
    meta: { operationKey: message.operationKey },
  });
  return { requeued: true };
}

export function firstPlanSummary(payload: PlanPayload): Record<string, unknown> {
  return {
    lines: payload.lines.length,
    suppliers: payload.suppliers.map((supplier) => ({
      supplierId: supplier.supplierId,
      supplierName: supplier.supplierName,
      lines: supplier.lines.length,
    })),
    uncovered: payload.uncovered.length,
    capBound: payload.capBound,
  };
}
