import { createHash } from "node:crypto";
import type {CompletedHostedInspection} from "../procurement/hostedLeadBridge";
import { currentOrderedPngScope,orderedPngTableId } from "../workflow/orderedPngTable";
import {boundRodSpec,matchBoundRodListing} from "../sourcing/metricRodEvidence";
import {anchorCapabilityMismatch} from "../sourcing/anchorCapability";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { compareValvePressureEvidence, valvePressureNeedsConfirmation } from "../sourcing/valvePressureEvidence";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress, verifiedPageKey } from "./outreachShortlist";
import { exactOfficialObservation, isCurrentWebEvidenceTime, officialObservationEvidenceId } from "./officialEvidenceFreshness";
import { missingPublicCapability } from "./publicCapability";
import { explicitFastenerSellerEvidence } from "./optionSourcingBasis";
import { extractListingSize, extractSpecsFromText } from "../sourcing/extract";
import { sizeToMm } from "../catalog/normalize";
import { isValveDescription } from "../catalog/valveIntake";
import { readBodyCatalogueIdentity, bodyCatalogueCapabilityMatches, bodyCatalogueSearchQueries } from "../sourcing/bodyCatalogueIdentity";
import { buildUnattendedSearchQueries, compoundDimensionEvidence, compoundFittingFamilyEvidence, compareSupplierSpecificationRoles, valveDesignCodes, compareA352GradeEvidence, a333Grade, a333GradeEvidence, a333PipeNominalSizeMatches, a350Grade, a350GradeEvidence, a351CastGrade, a351CastGradeEvidence, gateValveNominalSizeMatches, jsFlangeModifierNeedsConfirmation, flangeNominalSizeEvidence, normalizeA352Grade, conflictingFlangeEvidence, supplierCatalogueSupportsReview, normalizeIndustrialSearchEvidence } from "../sourcing/queries";
import { db } from "../db";
import { getTenantId } from "../tenant";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { applyInventoryCheck } from "../inventory/check";
import { discoverySearchBudget } from "../sourcing/research/costs";
import { buyerSpecificationGap } from "../workflow/buyerSpecificationGap";
import { isRequestedOptionsCandidate } from "../workflow/sourceBackedOptions";
import { collectSourceOptionsObservations, optionsDiscoveryAllowed, readSourceOptionForDiscovery } from "./vendorOptionsDiscovery";
import { findBuyerWordingResearch } from "./buyerWordingResearch";
import { readOrdinaryNoContact, type OrdinaryNoContact } from "./ordinaryContactExhaustion";
import { requisitionGasketDiscoveryHeld, requisitionGasketHandoffHold } from "../intake/requisitionGasketHold";
import { enqueueOptionRecovery,optionRecoveryKey,optionRecoveryToken } from "./optionDiscoveryRecovery";
import { inventoryCoverage } from "../inventory/coverage";
import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { SOURCE_FIRST_BASIS,sourceFirstSourcingIntent } from "../procurement/sourceFirstCoverage";
import { matchProduct } from "../inventory/matching";
import { knownManufacturerLabels, mandatoryLineManufacturer, supplierCoversManufacturer, MANUFACTURER_NOT_COVERED_REASON } from "./manufacturerEligibility";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { parseIndustrialSpecJson, withoutPackageValveMetadata } from "../catalog/industrialSpec";
import { normalizeGrade, normalizeMaterial, normalizeSize } from "../catalog/normalize";
import { procurementUnit } from "../catalog/procurementUnits";
import { sourcingNow, addDays } from "./clock";
import type { SourcingPolicyRecord } from "./policy";
import { classifyGovernorNeed, createGovernorRunBudget, governorEvidence, planGovernorRecovery, type GovernorOutcome, type GovernorPlan, type GovernorRunBudget } from "./sourcingGovernor";
import {
  normalizePublicContacts,
  classifyContactMethod,
  preferredContactEmail,
  type ContactMethodStatus,
} from "./contacts";

// Small local helper so the module stays independent of legacy procurement
// qualification heuristics while still using the shared deterministic matcher.
function parseIndustrialSpecJsonSafe(value: string | null | undefined) {
  return parseIndustrialSpecJson(value);
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "item", "line", "pcs", "piece", "pieces", "supply", "supplier",
  "steel", "stainless", "class", "type", "size", "standard", "grade", "material", "brand", "inch", "mm",
  "dn", "nps", "a", "of", "to", "in", "on", "x",
]);

function tokens(value: string): string[] {
  return [...new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((token) => token.length >= 2 && !STOP_WORDS.has(token)),
  )];
}

function normalizedText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function descriptionMatches(description: string, evidenceText: string): number {
  description = normalizeIndustrialSearchEvidence(description);
  evidenceText = normalizeIndustrialSearchEvidence(evidenceText);
  const wanted = normalizedText(description);
  const offered = normalizedText(evidenceText);
  if (!wanted || !offered) return 0;
  if (offered.includes(wanted) || wanted.includes(offered)) return 1;
  const wantedTokens = tokens(description);
  const offeredTokens = new Set(tokens(evidenceText));
  if (wantedTokens.length === 0) return 0;
  // Code-like tokens (P001, ARGF002, DN80, PN16, SS316) carry identity or
  // specification. When both sides use the same letter prefix with different
  // numbers (e.g. DN80 versus DN50, or ARGF002 versus ARGF001) the mention is
  // for a different variant even if the generic family words overlap.
  const codeLike = (list: string[]) => list.filter((token) => /^[a-z]+\d+[a-z0-9]*$/i.test(token));
  const wantedCodes = codeLike(wantedTokens);
  const offeredCodes = codeLike([...offeredTokens]);
  if (wantedCodes.length > 0 && offeredCodes.length > 0) {
    for (const wantedCode of wantedCodes) {
      const prefix = wantedCode.match(/^[a-z]+/i)?.[0] ?? "";
      if (!prefix) continue;
      const sameFamily = offeredCodes.filter((code) => code.startsWith(prefix) && /^\d/.test(code.slice(prefix.length)));
      if (sameFamily.length > 0 && !sameFamily.includes(wantedCode)) return 0.1;
    }
    if (wantedCodes.some((code) => offeredTokens.has(code))) return 0.95;
  }
  const overlap = wantedTokens.filter((token) => offeredTokens.has(token)).length;
  return overlap / wantedTokens.length;
}

function validEmail(email: string | null | undefined): string | null {
  const value = (email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return null;
  return value;
}

export type QualifiedCandidate = {
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  vendorType: "APPROVED" | "PROSPECT";
  score: number;
  sources: string[];
  evidence: Array<{ source: string; detail: string; sourceUrl?: string | null; priceOnRequest?: boolean }>;
};

/** A concrete SKU title/URL may contradict a broad or noisy catalogue snippet.
 * Primary keys are negative evidence only: their absence cannot prove a match. */
export function valveListingConflict(
  item: { description: string; pressureRating?: string | null; size?: string | null; standard?: string | null },
  listing: { title?: string | null; url?: string | null },
): string | null {
  if (!isValveDescription(item.description)) return null;
  const title = listing.title ?? "";
  let slug = "";
  try {
    const url = new URL(listing.url ?? "");
    slug = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "").replace(/\.[a-z]{2,5}$/i, "");
  } catch { /* no SKU URL */ }
  const explicitSkuSize = slug.match(/(?:^|[-_])(\d+(?:\.\d+)?)[-_](?:in|inch|inches)[-_](?=(?:cl(?:ass)?)[-_]?\d)/i)?.[1];
  const slugText = slug.replace(/[_-]+/g, " ");
  const primary = [title, slugText].filter(Boolean);
  for (const text of primary) {
    if (compareValvePressureEvidence({
      requestedDescription: item.description, requestedPressure: item.pressureRating, offeredEvidence: "Valve " + text,
    }) === "MISMATCH") return "Offered product listing pressure class conflicts with the requested valve class.";
    const role = compareSupplierSpecificationRoles({
      standard: valveDesignCodes([item.standard, item.description].filter(Boolean).join(" ")).join(" "),
    }, {}, text);
    if (role.standardMismatch) return "Offered product listing standard conflicts with the requested valve design or interface.";
  }
  const titleSize = extractListingSize(title);
  const nominal = (value: string) => {
    const clean = value.trim().replace(/^NPS\s*/i, "");
    return sizeToMm(/^\d+(?:\.\d+|\/\d+|[ -]+\d\/\d+)?$/.test(clean) ? clean + " in" : clean);
  };
  const wanted = item.size ? nominal(item.size) : null;
  for (const size of [titleSize, explicitSkuSize]) {
    const actual = size ? nominal(size) : null;
    if (actual != null && wanted != null && Math.abs(actual - wanted) > 1.0) {
      return "Offered product listing nominal size conflicts with the requested valve size.";
    }
  }
  return null;
}

export async function offeredSpecMismatch(
  item: { description: string; material: string | null; grade: string | null; size: string | null; standard: string | null; pressureRating?: string | null },
  offered: { material?: string | null; grade?: string | null; size?: string | null; standard?: string | null },
  capabilityText = "",
): Promise<string | null> {
  if (compareValvePressureEvidence({
    requestedDescription: item.description,
    requestedPressure: item.pressureRating,
    offeredEvidence: capabilityText,
  }) === "MISMATCH") return "Offered valve pressure class differs from the requested pressure class.";
  const roles = compareSupplierSpecificationRoles(isValveDescription(item.description) ? { ...item, standard: [item.standard, ...valveDesignCodes(item.description)].filter(Boolean).join(" ") } : item, offered, capabilityText);
  // Workbook lines can store API/ISO valve design in the typed standard while
  // leaving the required flange interface only in their original description.
  // Keep that interface separate from API 602 and ASME B16.34 valve design.
  const interfaceCodes = (text: string) => new Set([...text.matchAll(/\b(?:ASME[\s-]*|ANSI[\s-]*)?B16\s*\.\s*(5|47)\b/gi)]
    .map((match) => "ASME B16." + match[1]));
  const requestedInterface = isValveDescription(item.description) ? interfaceCodes(item.description) : new Set<string>();
  const suppliedInterface = requestedInterface.size ? interfaceCodes([offered.standard, capabilityText].filter(Boolean).join(" ")) : new Set<string>();
  const missingInterface = [...requestedInterface].some((code) => !suppliedInterface.has(code));
  const unexpectedInterface = [...suppliedInterface].some((code) => !requestedInterface.has(code));
  if (missingInterface && unexpectedInterface && suppliedInterface.size === 1 && ![...suppliedInterface].some((code) => requestedInterface.has(code))) {
    return "Offered valve flange interface standard conflicts with the requested standard.";
  }
  const interfaceUnconfirmed = requestedInterface.size > 0 && (missingInterface || unexpectedInterface);
  const offeredMaterial = normalizeMaterial(offered.material ?? null);
  const requestedMaterial = normalizeMaterial(item.material ?? null);
  const materialCode = (value: string | null | undefined) => a350Grade(value) ? "350" : (value && normalizeA352Grade(value) && /A[\s-]*352/i.test(value)) ? "352" : value?.trim().match(/^(?:ASTM\s+|ASME\s+)?S?A[\s-]*(105|106|234|333|350|352|420|516|694|860)$/i)?.[1];
  const offeredCode = materialCode(offered.material);
  const sameBareMaterialCode = Boolean(offeredCode && offeredCode === materialCode(item.material));
  if (offered.material && item.material && offeredMaterial !== requestedMaterial && !sameBareMaterialCode && !roles.compatibleMaterialFamily && !roles.materialUnconfirmed) {
    const equivalences = await db.materialEquivalence.findMany({
      where: { isActive: true },
      select: { requestedMaterial: true, offeredMaterial: true, requestedGrade: true, offeredGrade: true },
    });
    const approved = equivalences.some(
      (rule) =>
        normalizeMaterial(rule.requestedMaterial) === requestedMaterial &&
        normalizeMaterial(rule.offeredMaterial) === offeredMaterial &&
        (!rule.requestedGrade || normalizeGrade(rule.requestedGrade) === normalizeGrade(item.grade ?? "")) &&
        (!rule.offeredGrade || normalizeGrade(rule.offeredGrade) === normalizeGrade(offered.grade ?? "")),
    );
    if (!approved) return `Offered material ${offered.material} does not match requested ${item.material}.`;
  }
  const flangeNominal = offered.size && item.size ? flangeNominalSizeEvidence(item.description, item.size, offered.size, capabilityText) : null;
  if (offered.size && item.size && flangeNominal !== "RANGE" && flangeNominal !== "EXACT" && normalizeSize(offered.size) !== normalizeSize(item.size) &&
    !gateValveNominalSizeMatches(item.description, item.size, offered.size) &&
    !(/^\d+(?:\.\d+)?\s*mm$/i.test(offered.size) && Number.parseFloat(offered.size)===boundRodSpec(item.description)?.lengthMm && matchBoundRodListing(item.description,item.size,capabilityText)) &&
    !a333PipeNominalSizeMatches(item.description, item.material, item.size, offered.size, item.standard)) {
    return `Offered size ${offered.size} does not match requested ${item.size}.`;
  }
  const comparableGrade = (value: string) => normalizeGrade(normalizeIndustrialSearchEvidence(value))
    ?.replace(/^(?:ASTM|ASME)?(?:A|SA)(?:234|420)[.-]?(?=(?:WPB|WPC|WPL\d+)$)/, "");
  const requestedA352Grade = /A[\s-]*352/i.test([item.material, item.grade].join(" "))
    ? normalizeA352Grade(item.grade) ?? normalizeA352Grade(item.material) : null;
  const gradeEvidence = requestedA352Grade ? compareA352GradeEvidence(requestedA352Grade, offered.material, offered.grade, capabilityText) : null;
  if (gradeEvidence === "MISMATCH") return "Offered ASTM A352 grade differs from the requested grade.";
  const requestedA333Grade = a333Grade(item.grade) ?? a333Grade(item.grade, /\bS?A[\s-]*333\b/i.test(item.material ?? "")) ?? a333Grade(item.material);
  const pipeGradeEvidence = requestedA333Grade == null ? null :
    a333GradeEvidence(requestedA333Grade, offered.material, offered.grade, offered.standard, capabilityText);
  if (pipeGradeEvidence === "MISMATCH") return "Offered ASTM A333 grade differs from the requested grade.";
  const requestedA350Grade = a350Grade(item.grade) ?? a350Grade(item.grade, /\bS?A\s*350\b/i.test(item.material ?? "")) ?? a350Grade(item.material);
  const flangeGradeEvidence = requestedA350Grade == null ? null :
    a350GradeEvidence(requestedA350Grade, offered.material, offered.grade, offered.standard, capabilityText);
  if (flangeGradeEvidence === "MISMATCH") return "Offered ASTM A350 grade or class differs from the requested grade.";
  const requestedA351Grade = a351CastGrade(item.grade) ?? a351CastGrade(item.grade, /\bS?A[\s-]*351\b/i.test(item.material ?? "")) ?? a351CastGrade(item.material);
  const castGradeEvidence = requestedA351Grade == null ? null :
    a351CastGradeEvidence(requestedA351Grade, offered.material, offered.grade, offered.standard, capabilityText);
  if (castGradeEvidence === "MISMATCH") return "Offered ASTM A351 cast grade differs from the requested grade.";
  if (!requestedA352Grade && requestedA333Grade == null && requestedA350Grade == null && requestedA351Grade == null && offered.grade && item.grade && comparableGrade(offered.grade) !== comparableGrade(item.grade)) {
    return `Offered grade ${offered.grade} does not match requested ${item.grade}.`;
  }
  if (roles.materialMismatch) return "Offered material specification conflicts with the requested material specification.";
  if (roles.standardMismatch) return "Offered dimensional standard conflicts with the requested standard.";
  if (jsFlangeModifierNeedsConfirmation(item.description, capabilityText)) {
    return "Catalogue lead; the requested JS flange modifier needs confirmation before outreach.";
  }
  if (flangeNominal === "RANGE") {
    return "Catalogue lead; confirm the exact flange grade, schedule and project requirements before outreach.";
  }
  if (flangeGradeEvidence === "UNCONFIRMED") return "Catalogue lead; the requested ASTM A350 grade and class need confirmation before outreach.";
  if (pipeGradeEvidence === "UNCONFIRMED") return "Catalogue lead; the requested ASTM A333 grade needs confirmation before outreach.";
  if (gradeEvidence === "UNCONFIRMED") return "Catalogue lead; the requested ASTM A352 grade needs confirmation before outreach.";
  if (castGradeEvidence === "UNCONFIRMED") return "Catalogue lead; the requested ASTM A351 cast grade needs confirmation before outreach.";
  if (interfaceUnconfirmed) return "Catalogue lead; the requested valve flange interface needs confirmation before outreach.";
  if (roles.dimensionUnconfirmed) return "Catalogue lead; the requested dimensional standard needs confirmation before outreach.";
  if (roles.materialUnconfirmed || roles.compatibleMaterialFamily && !roles.materialEvidenceConfirmed) {
    return "Catalogue lead; the listed material family does not confirm the requested material specification.";
  }
  return null;
}

async function supplierExclusionReason(
  supplier: {
    status: string;
    doNotContact: boolean;
    bouncedAt: Date | null;
    email: string | null;
    name: string;
    notes: string | null;
    contacts: Array<{ email: string | null }>;
  },
  excludedIdentifiers: Set<string>,
): Promise<string | null> {
  if (supplier.doNotContact) return "Supplier is marked do not contact.";
  if (supplier.status === "BLOCKED") return "Supplier is blocked.";
  if (supplier.bouncedAt) return "Supplier email previously bounced.";
  if (/sample|test only|do not use/i.test(`${supplier.name} ${supplier.notes ?? ""}`)) {
    return "Sample or test recipient is not eligible for live outreach.";
  }
  const emails = [supplier.email, ...supplier.contacts.map((contact) => contact.email)]
    .map((email) => validEmail(email))
    .filter((email): email is string => Boolean(email));
  if (emails.length === 0) return "No valid email contact is recorded.";
  if (emails.some((email) => excludedIdentifiers.has(email))) {
    return "Supplier contact matches an exclusion list entry.";
  }
  return null;
}

export type DiscoveredLine = {
  enquiryItemId: string;
  lineNo: number;
  description: string;
  action: "NONE" | "DISCOVER" | "HARD_CAP" | "CLARIFY" | "RESEARCH_ONLY" | "OPTIONS_DISCOVERY";
  reason?: string;
  qualified: QualifiedCandidate[];
  evidenceCount: number;
  completedHostedInspection?:CompletedHostedInspection;
};

export async function ensureDiscoveryRecords(enquiryId: string, lineIds?: readonly string[]): Promise<void> {
  if (lineIds?.length === 0) return;
  const items = await db.enquiryItem.findMany({
    where: { enquiryId, retiredAt: null, ...(lineIds ? { id: { in: [...lineIds] } } : {}) },
    select: { id: true },
  });
  for (const item of items) {
    await db.sourcingDiscoveryLine.upsert({
      where: { enquiryId_enquiryItemId: { enquiryId, enquiryItemId: item.id } },
      update: {},
      create: { enquiryId, enquiryItemId: item.id, status: "PENDING" },
    });
  }
}

function searchCacheCandidates(payloadJson: string): Array<{
  supplierName?: string;
  supplierEmail?: string;
  email?: string;
  sourceUrl?: string;
  title?: string;
  snippet?: string;
  priceOnRequest?: boolean;
  directoryOnly?: boolean;
  kind?: string;
}> {
  const parsed = parseJson<unknown>(payloadJson, null);
  if (!parsed) return [];
  if (Array.isArray(parsed)) {
    return parsed.flatMap((entry) => searchCacheCandidates(JSON.stringify(entry)).map((inner) => ({
      ...inner,
      ...(typeof entry === "object" && entry ? (entry as Record<string, unknown>) : {}),
    } as never)));
  }
  if (typeof parsed === "object" && parsed) {
    const record = parsed as Record<string, unknown>;
    if (Array.isArray(record.results)) {
      return record.results.flatMap((entry) =>
        typeof entry === "object" && entry ? [{ ...(entry as Record<string, unknown>) }] as never[] : [],
      );
    }
    return [record as never];
  }
  return [];
}

async function discoverForLine(input: {
  hostedListings?:readonly string[];
  nativeResearch?: { allowPublic: boolean; sourceId?: string; sourceVersion?: string; deadlineAt?:number };
  enquiry: { id: string; publicRef: string; rawText: string; currency: string | null; deliveryLocation: string | null; deliveryDate: Date | null;
    responseDeadline: Date | null; extractedJson?: string | null };
  item: {
    id: string;
    lineNo: number;
    description: string;
    category: string | null;
    brand: string | null;
    size: string | null;
    material: string | null;
    grade: string | null;
    pressureRating: string | null;
    schedule: string | null;
    standard: string | null;
    quantity: number | null;
    unit: string | null;
    quantityFromStock: number;
    inventoryStatus: string;
    inventoryCheckedAt: Date | null;
    stockIsStale: boolean;
    stockMatchStatus: string | null;
    matchedProductId: string | null;
    missingFields: string;
    reviewStatus: string;
    fastenerSpecJson: string | null;
    industrialSpecJson: string | null;
    extractedJson: string | null;
    sourceRef?: string | null;
    sourceKey?: string | null;
  };
  previousNoContact: unknown;
  toSource: number;
  policy: SourcingPolicyRecord;
  now: Date;
  excludedIdentifiers: Set<string>;
  governorBudget: GovernorRunBudget;
  existingEvidence: Array<{
    supplierId: string | null;
    supplierName: string;
    source: string;
    qualified: boolean;
    reason: string | null;
    evidenceJson: string;
    createdAt?: Date;
  }>;
}): Promise<{ qualified: QualifiedCandidate[]; evidence: Array<Record<string, unknown>>; ordinaryNoContact: OrdinaryNoContact|null; nativeResearchComplete:boolean; completedHostedInspection?:CompletedHostedInspection }> {
  const { item, now, policy, excludedIdentifiers } = input;
  const catalogue = readBodyCatalogueIdentity(item, input.enquiry.extractedJson);
  const evidenceOut: Array<Record<string, unknown>> = [];
  let completedHostedInspection:CompletedHostedInspection|undefined;
  const extracted = parseJson<{ secondarySize?: unknown; otherSpecs?: { secondarySize?: unknown } }>(item.extractedJson ?? "{}", {});
  const persistedIndustrial = parseIndustrialSpecJsonSafe(item.industrialSpecJson);
  const industrial = persistedIndustrial ? withoutPackageValveMetadata(persistedIndustrial, item.description) : null;
  const secondary = industrial?.attributes.secondarySize ?? extracted.otherSpecs?.secondarySize ?? extracted.secondarySize;
  const secondarySize = typeof secondary === "string" && secondary.trim() ? secondary.trim() : null;
  const primarySize = industrial?.attributes.size ?? item.size;
  const bySupplier = new Map<string, QualifiedCandidate>();
  const declaredBrandsOnly = (brands: string | null | undefined) => typeof brands === "string" && brands.trim() !== "" && brands.trim() !== "[]";
  const lineManufacturer = await mandatoryLineManufacturer(db, item, await knownManufacturerLabels(db));

  const supplierSelect = {
    id: true,
    name: true,
    email: true,
    status: true,
    identityStatus: true,
    doNotContact: true,
    bouncedAt: true,
    notes: true,
    website: true,
    domain: true,
    brands: true,
    contacts: { select: { email: true } },
  } as const;

  type SupplierRow = {
    id: string;
    name: string;
    email: string | null;
    status: string;
    identityStatus: string;
    doNotContact: boolean;
    bouncedAt: Date | null;
    notes: string | null;
    website: string | null;
    domain: string | null;
    brands?: string | null;
    contacts: Array<{ email: string | null }>;
  };

  const consider = async (args: {
    supplier: SupplierRow;
    source: string;
    score: number;
    detail: string;
    sourceUrl?: string | null;
    priceOnRequest?: boolean;
    capabilityText?: string;
    listingTitle?: string | null;
    observedProductPage?: boolean;
    observedProductAt?: string | null;
    /** An already persisted row may qualify again but never renew itself. */
    existingObservation?: boolean;
    contactProvenance?: Parameters<typeof hasOfficialOutreachContact>[0]["contact"];
    offeredSpec?: { material?: string | null; grade?: string | null; size?: string | null; standard?: string | null };
  }) => {
    const { supplier, source } = args;
    const exclusion = await supplierExclusionReason(supplier, excludedIdentifiers);
    if (exclusion) {
      evidenceOut.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        source,
        qualified: false,
        reason: exclusion,
        evidenceJson: { detail: args.detail, sourceUrl: args.sourceUrl ?? null },
      });
      return;
    }
    const capabilityText = args.capabilityText ?? args.detail;
    // Manufacturer segregation: a supplier that declares its manufacturers/brands is
    // never qualified for a line whose mandatory manufacturer it does not declare,
    // even when a similar catalogue row of another manufacturer overlaps in wording.
    if (declaredBrandsOnly(supplier.brands) && !supplierCoversManufacturer(supplier.brands, lineManufacturer)) {
      evidenceOut.push({
        supplierId: supplier.id, supplierName: supplier.name, source, qualified: false,
        reason: MANUFACTURER_NOT_COVERED_REASON,
        evidenceJson: { detail: args.detail, sourceUrl: args.sourceUrl ?? null, manufacturerNotCovered: true },
      });
      return;
    }
    const strictFastener = source === "SEARCH" || source === "SEARCH_CACHE" ? explicitFastenerSellerEvidence(item.description,capabilityText) : null;
    if (strictFastener===false) {
      evidenceOut.push({supplierId:supplier.id,supplierName:supplier.name,source,qualified:false,reason:"Catalogue lead; exact attributed fastener dimensions, thread and component wording need confirmation before outreach.",evidenceJson:{detail:args.detail,sourceUrl:args.sourceUrl??null,reviewLead:true}});
      return;
    }
    if (source === "SEARCH" || source === "SEARCH_CACHE") {
      const purpose = supplierSourcePurpose(args.sourceUrl, capabilityText);
      if (purpose !== "OTHER") {
        evidenceOut.push({
          supplierId: supplier.id, supplierName: supplier.name, source, qualified: false,
          reason: purpose === "BUYER" ? "Buyer procurement notices do not prove supplier capability." : "Source purpose needs review before automated outreach.",
          evidenceJson: { detail: args.detail, sourceUrl: args.sourceUrl ?? null, sourcePurpose: purpose },
        });
        return;
      }
    }
    const anchorMismatch=anchorCapabilityMismatch(item.description,capabilityText,args.listingTitle);
    if (anchorMismatch) {
      evidenceOut.push({supplierId:supplier.id,supplierName:supplier.name,source,qualified:false,reason:anchorMismatch,
        evidenceJson:{detail:args.detail,sourceUrl:args.sourceUrl??null,reviewLead:true}});
      return;
    }
    if (catalogue && !bodyCatalogueCapabilityMatches(catalogue, capabilityText)) {
      evidenceOut.push({ supplierId:supplier.id, supplierName:supplier.name, source, qualified:false,
        reason: "The supplier evidence does not show the exact manufacturer and part number stated by the buyer.",
        evidenceJson: { detail:args.detail, sourceUrl:args.sourceUrl??null, reviewLead:true } });
      return;
    }
    const relevance = descriptionMatches(item.description, capabilityText);
    if (relevance < 0.55 && strictFastener!==true) {
      evidenceOut.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        source,
        qualified: false,
        reason: "Catalog or directory mention does not demonstrate item-specific capability.",
        evidenceJson: { detail: args.detail, relevance },
      });
      return;
    }
    // Deterministic specification check when structured fields are available.
    const dimensionMatch = secondarySize ? compoundDimensionEvidence(primarySize, secondarySize, capabilityText) : null;
    const familyMatch = secondarySize ? compoundFittingFamilyEvidence(item.description, capabilityText) : null;
    const web = source === "SEARCH" || source === "SEARCH_CACHE";
    const mismatch = (web ? valveListingConflict(item, { title: args.listingTitle, url: args.sourceUrl }) : null) ??
      conflictingFlangeEvidence(item.description, capabilityText) ??
      (familyMatch === "MISMATCH" ? "Offered fitting type conflicts with the request." :
        dimensionMatch === "MISMATCH" ? "Offered run and branch size do not match the request." : null) ??
      await offeredSpecMismatch(item, { ...args.offeredSpec, ...(secondarySize ? { size: null } : {}) }, capabilityText) ??
      (web && valvePressureNeedsConfirmation({ requestedDescription: item.description, requestedPressure: item.pressureRating, offeredEvidence: capabilityText }) ?
        "Catalogue lead; the requested valve pressure class needs exact confirmation before outreach." : null) ??
      ((dimensionMatch === "UNCONFIRMED" || familyMatch === "UNCONFIRMED") ? "Catalogue lead; run and branch sizes need confirmation before outreach." : null);
    if (mismatch) {
      evidenceOut.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        source,
        qualified: false,
        reason: mismatch,
        evidenceJson: { detail: args.detail, sourceUrl: args.sourceUrl ?? null, ...(mismatch.startsWith("Catalogue lead;") ? { reviewLead: true } : {}) },
      });
      return;
    }
    const email = supplierOutreachAddress(supplier.email, supplier.contacts);
    if (!email) {
      evidenceOut.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        source,
        qualified: false,
        reason: "No valid email contact is recorded.",
        evidenceJson: { detail: args.detail },
      });
      return;
    }
    const webProofMissing = source === "SEARCH" &&
      (!args.observedProductPage || !hasOfficialOutreachContact({
        supplierWebsite:supplier.website, supplierDomain:supplier.domain, email, capabilityUrl:args.sourceUrl, contact:args.contactProvenance,
      }) || !exactOfficialObservation({ sourceUrl: args.sourceUrl, observedProductAt: args.observedProductAt,
        capabilityText, email, contact: args.contactProvenance }, sourcingNow()));
    if (webProofMissing || source === "SEARCH_CACHE" || (source === "MANUAL_EVIDENCE" && supplier.identityStatus !== "VERIFIED")) {
      evidenceOut.push({ supplierId:supplier.id, supplierName:supplier.name, source, qualified:false,
        reason: "Catalogue lead; the exact supplier address or product listing needs verification before outreach.",
        evidenceJson: { detail:args.detail, sourceUrl:args.sourceUrl, reviewLead:true, contactProvenance:args.contactProvenance } });
      return;
    }
    const vendorType: "APPROVED" | "PROSPECT" =
      supplier.status === "ACTIVE" && supplier.identityStatus === "VERIFIED" ? "APPROVED" : "PROSPECT";
    const existing = bySupplier.get(supplier.id);
    if (existing) {
      existing.sources.push(source);
      existing.score = Math.max(existing.score, args.score);
      existing.evidence.push({ source, detail: args.detail, sourceUrl: args.sourceUrl ?? null, priceOnRequest: args.priceOnRequest });
    } else {
      bySupplier.set(supplier.id, {
        supplierId: supplier.id,
        supplierName: supplier.name,
        supplierEmail: email,
        vendorType,
        score: args.score,
        sources: [source],
        evidence: [{ source, detail: args.detail, sourceUrl: args.sourceUrl ?? null, priceOnRequest: args.priceOnRequest }],
      });
    }
    if (!args.existingObservation) evidenceOut.push({
      supplierId: supplier.id,
      supplierName: supplier.name,
      source,
      qualified: true,
      reason: null,
      evidenceJson: { detail: args.detail, sourceUrl: args.sourceUrl ?? null, priceOnRequest: args.priceOnRequest, vendorType, listingTitle: args.listingTitle?.slice(0, 350), capabilityText: capabilityText.slice(0, web ? 12000 : 1800), compoundConfirmed: dimensionMatch === "MATCH", observedProductPage: args.observedProductPage, observedProductAt: args.observedProductAt, contactProvenance: args.contactProvenance },
    });
  };

  // 1. Internal supplier catalog (item-specific capability, exact or equivalent).
  const itemTokens = tokens(item.description).slice(0, 10);
  const catalogRows = await db.supplierProduct.findMany({
    where: {
      OR: [
        ...itemTokens.map((token) => ({ title: { contains: token, mode: "insensitive" as const } })),
        ...itemTokens.map((token) => ({ description: { contains: token, mode: "insensitive" as const } })),
        ...itemTokens.map((token) => ({ sku: { contains: token, mode: "insensitive" as const } })),
      ],
    },
    include: { supplier: { select: supplierSelect } },
    orderBy: { lastSeenAt: "desc" },
    take: 250,
  });
  for (const row of catalogRows) {
    const relevance = descriptionMatches(item.description, `${row.title} ${row.description ?? ""} ${row.sku ?? ""}`);
    if (relevance < 0.55) continue;
    let specs: { material?: string | null; grade?: string | null; size?: string | null; standard?: string | null } = {};
    try {
      specs = parseJson<Record<string, string>>(row.specs ?? "{}", {});
    } catch {
      specs = {};
    }
    await consider({
      supplier: row.supplier as unknown as SupplierRow,
      source: "INTERNAL_CATALOG",
      score: 0.85 + relevance * 0.15,
      detail: `Supplier catalog: ${row.title}${row.sku ? ` (${row.sku})` : ""}`,
      sourceUrl: row.sourceUrl,
      priceOnRequest: row.unitPrice == null,
      capabilityText: `${row.title} ${row.description ?? ""} ${row.sku ?? ""}`,
      offeredSpec: {
        material: specs.material ?? null,
        grade: specs.grade ?? null,
        size: specs.size ?? null,
        standard: specs.standard ?? null,
      },
    });
  }

  // 2. Verified purchase history / prior written quotes for the same product.
  const priorQuoteRows = await db.supplierQuote.findMany({
    where: {
      supplier: { status: { not: "BLOCKED" } },
      status: "RESPONDED",
      items: { some: { unitPrice: { gt: 0 }, description: { contains: itemTokens[0] ?? item.description.slice(0, 16), mode: "insensitive" } } },
    },
    include: { supplier: { select: supplierSelect }, items: true },
    orderBy: { createdAt: "desc" },
    take: 30,
  });
  for (const quote of priorQuoteRows) {
    if (!quote.supplier) continue;
    // Unpriced outbound requests and this request's own quote line cannot
    // serve as historical coverage.
    const matchingItem = quote.items.find((line) => Number(line.unitPrice) > 0 &&
      (line.enquiryItemId ?? quote.enquiryItemId) !== item.id &&
      descriptionMatches(item.description, line.description) >= 0.55);
    if (!matchingItem) continue;
    await consider({
      supplier: quote.supplier as unknown as SupplierRow,
      source: "PRIOR_QUOTE",
      score: 0.9,
      detail: `Prior supplier quote for ${matchingItem.description}`,
      priceOnRequest: true,
      capabilityText: matchingItem.description,
    });
  }

  // 3. Organization-scoped, unexpired search/page cache.
  const cacheRows = await db.searchCache.findMany({
    where: { expiresAt: { gt: now } },
    orderBy: { fetchedAt: "desc" },
    take: 100,
  });
  for (const cache of cacheRows) {
    if (!cache.payloadJson.includes(itemTokens[0] ?? "")) continue;
    for (const entry of searchCacheCandidates(cache.payloadJson)) {
      const sourceUrl = entry.sourceUrl ?? cache.sourceUrl;
      const detailText = [entry.title, entry.snippet].filter(Boolean).join(" ");
      const purpose = supplierSourcePurpose(sourceUrl, detailText);
      if (purpose !== "OTHER") {
        evidenceOut.push({
          supplierId: null, supplierName: entry.supplierName ?? entry.title ?? "Cached listing",
          source: "SEARCH_CACHE", qualified: false,
          reason: purpose === "BUYER" ? "Buyer procurement notices do not prove supplier capability." : "Source purpose needs review before automated outreach.",
          evidenceJson: { detail: "Cached listing screened for buyer solicitation", sourceUrl, sourcePurpose: purpose },
        });
        continue;
      }
      if (descriptionMatches(item.description, detailText) >= 0.55) {
        evidenceOut.push({
          supplierId:null, supplierName:entry.supplierName ?? entry.title ?? "Cached listing",
          source:"SEARCH_CACHE",qualified:false,reason:"Cached catalogue lead; recheck the exact product and published address before outreach.",
          evidenceJson:{ detail:entry.title ?? "cached listing", sourceUrl, reviewLead:true, cacheId:cache.id },
        });
      }
    }
  }

  // 4. Fresh configured search provider (cold discovery) — gated by real need.
  // Compare the bounded set of verified suppliers before the separate RFQ cap.
  // Cached lead hints cannot suppress fresh search; revalidated recent first-party evidence can.
  const freshConfig = parseJson<{
    maxSearchQueries?: number;
    competitionTarget?: number;
    country?: string | null;
    researchTimeoutMs?: number;
    allowFreshSearch?: boolean;
  }>(policy.escalationJson ?? "{}", {});
  const competitionTarget = Math.max(1, Math.min(10, freshConfig.competitionTarget ?? 2));
  const maxSearchQueries = Math.max(1, Math.min(5, freshConfig.maxSearchQueries ?? 2));
  // 4. Existing recorded evidence rows (idempotent re-runs).
  for (const existing of input.existingEvidence) {
    if (!existing.supplierId) continue;
    const saved = parseJson<{ compoundConfirmed?: boolean; capabilityText?: string; sourceUrl?: string; detail?: string; priceOnRequest?: boolean; listingTitle?: string; observedProductPage?: boolean; observedProductAt?: string; contactProvenance?: Parameters<typeof hasOfficialOutreachContact>[0]["contact"] }>(existing.evidenceJson, {});
    const qualifiedRecentSearch = existing.source === "SEARCH" &&
      isCurrentWebEvidenceTime(existing.createdAt, now) &&
      (!secondarySize || saved.compoundConfirmed === true) && Boolean(saved.capabilityText);
    if (existing.qualified && (existing.source === "MANUAL_EVIDENCE" || qualifiedRecentSearch)) {
      const supplier = await db.supplier.findUnique({ where: { id: existing.supplierId }, select: supplierSelect });
      if (supplier) {
        await consider({
          supplier: supplier as unknown as SupplierRow,
          source: existing.source,
          score: 1,
          detail: saved.detail ?? "Recorded sourcing evidence.",
          sourceUrl: saved.sourceUrl,
          listingTitle: saved.listingTitle,
          priceOnRequest: saved.priceOnRequest,
          observedProductPage: saved.observedProductPage,
          observedProductAt: saved.observedProductAt,
          existingObservation: true,
          contactProvenance: saved.contactProvenance,
          capabilityText: saved.capabilityText ?? `${existing.supplierName} ${existing.evidenceJson}`,
        });
      }
    }
  }

  // Inventory timestamps and routine attempt counters are not new demand.
  // The fingerprint changes only with the scoped source, sourcing terms,
  // policy/exclusions or the quantity actually needing research.
  const ordinaryScope=createHash("sha256").update(JSON.stringify(["ordinary-no-contact-v1",
    policy.organizationId,input.enquiry.id,input.enquiry.rawText,input.enquiry.extractedJson,input.enquiry.currency,
    input.enquiry.deliveryLocation,input.enquiry.deliveryDate,input.enquiry.responseDeadline,
    item.id,item.sourceKey,item.sourceRef,item.description,item.category,item.brand,primarySize,secondarySize,
    item.material,item.grade,item.pressureRating,item.schedule,item.standard,item.quantity,item.unit,input.toSource,
    item.fastenerSpecJson,item.industrialSpecJson,item.extractedJson,item.reviewStatus,
    policy.version,policy.escalationJson,[...excludedIdentifiers].sort(),
  ])).digest("hex");
  let ordinaryNoContact=readOrdinaryNoContact(input.previousNoContact);
  if(!ordinaryNoContact||ordinaryNoContact.scope!==ordinaryScope||new Date(ordinaryNoContact.checkedAt)>now)ordinaryNoContact=null;
  const { webSearchAdapter } = await import("../sourcing/adapters/web");
  const freshAllowed =
    (!input.nativeResearch || input.nativeResearch.allowPublic) &&
    (!ordinaryNoContact || !!input.hostedListings?.length) &&
    policy.outreachEnabled === true &&
    policy.pausedAt == null &&
    freshConfig.allowFreshSearch !== false &&
    bySupplier.size < competitionTarget &&
    ![...bySupplier.values()].some(candidate => candidate.sources.includes("SEARCH")) &&
    (!catalogue || catalogue.makers.length > 0) && (!!input.hostedListings?.length || webSearchAdapter.available());

  let nativeResearchComplete=!freshAllowed;
  if (freshAllowed) {
    try {
      const country = freshConfig.country ?? "AE";
      const queries = catalogue
        ? bodyCatalogueSearchQueries(catalogue, country === "AE" ? "UAE" : country, maxSearchQueries)
        : buildUnattendedSearchQueries({
        ...item,
        size: primarySize,
        secondarySize,
        location: country === "AE" ? "UAE" : country,
      }, maxSearchQueries);
      const context = {
        runId: `discovery-${item.id}`,
        organizationId: getTenantId() ?? "__unset__",
        request: {
          description: item.description,
          quantity: item.quantity ?? 1,
          unit: item.unit ?? "pcs",
          category: item.category,
          material: item.material,
          size: primarySize,
          secondarySize,
          grade: item.grade,
          pressureRating: item.pressureRating,
          schedule: item.schedule,
          standard: item.standard,
          brand: item.brand,
        },
        fetchPages: true,
        webSearchEnabled: true,
        providerStrategy: "FALLBACK" as const,
        country: freshConfig.country ?? "AE",
        limits: { webSearchEnabled: true, maxSearchQueries },
      } as any;
      type SearchResult = Awaited<ReturnType<typeof webSearchAdapter.search>>;
      let completeFreshChecks=true, checkedProductWithoutContact=false, contactNeedsRecheck=false;
      async function qualifySearchResult(result: SearchResult) {
        completeFreshChecks &&= result.status==="OK" && !result.budgetStopped &&
          result.queries.length>0 && result.queries.every(q=>q.status==="OK");

        if ((result.status === "OK" || result.status === "PARTIAL") && result.candidates.length > 0) {
          for (const candidate of result.candidates) {

            const evidence = (candidate.evidence ?? {}) as Record<string, unknown>;
            const rawSpecs = (evidence.specifications ?? {}) as Record<string, unknown>;
            const offeredSpec = {
              material: typeof rawSpecs.material === "string" ? rawSpecs.material : null,
              grade: typeof rawSpecs.grade === "string" ? rawSpecs.grade : null,
              size: typeof rawSpecs.size === "string" ? rawSpecs.size : null,
              standard: typeof rawSpecs.standard === "string" ? rawSpecs.standard : null,
            };
            const sourceUrl = candidate.sourceUrl ?? (evidence.sourceUrl as string | undefined) ?? null;
            const publicCatalogueUrl = (() => {
              try {
                const url = new URL(sourceUrl ?? "");
                return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
                  evidence.listingType !== "DIRECTORY_LISTING";
              } catch { return false; }
            })();
            const snippet = candidate.snippet ?? (evidence.snippet as string | undefined) ?? "";
            const displayName = String(candidate.supplierName ?? candidate.title ?? "search listing").trim();
            const webLead = [candidate.title, snippet].filter(Boolean).join(" ");
            const listing = evidence.firstPartyListing as { sourceUrl?: unknown; text?: unknown; observedAt?: unknown } | undefined;
            const observedProductAt = typeof listing?.observedAt === "string" ? listing.observedAt : null;
            const listingKey = verifiedPageKey(listing?.sourceUrl);
            const observedProductPage = Boolean(listingKey && listingKey === verifiedPageKey(sourceUrl) && typeof listing?.text === "string" && listing.text.trim());
            const capability = observedProductPage ? String(listing?.text).slice(0,12000) : webLead;
            if (observedProductPage) {
              const observed = extractSpecsFromText(capability);
              offeredSpec.material = observed.material ?? null;
              offeredSpec.grade = observed.grade ?? null;
              offeredSpec.size = observed.size ?? null;
              offeredSpec.standard = observed.standard ?? null;
            }
            const strictFastener = explicitFastenerSellerEvidence(item.description,capability);
            if (strictFastener===false) {
              evidenceOut.push({supplierId:null,supplierName:displayName,source:"SEARCH",qualified:false,reason:"Catalogue lead; exact attributed fastener dimensions, thread and component wording need confirmation before outreach.",evidenceJson:{detail:"Public fastener catalogue did not prove the requested literal scope",sourceUrl,reviewLead:true}});
              continue;
            }
            const purpose = supplierSourcePurpose(sourceUrl, capability);
            if (purpose !== "OTHER") {
              evidenceOut.push({
                supplierId: null, supplierName: displayName, source: "SEARCH", qualified: false,
                reason: purpose === "BUYER" ? "Buyer procurement notices do not prove supplier capability." : "Source purpose needs review before automated outreach.",
                evidenceJson: { detail: "Public listing screened for buyer solicitation", sourceUrl, sourcePurpose: purpose },
              });
              continue;
            }
            const dimensionMatch = secondarySize ? compoundDimensionEvidence(primarySize, secondarySize, capability) : null;
            const familyMatch = secondarySize ? compoundFittingFamilyEvidence(item.description, capability) : null;
            const gradeText = normalizedText(normalizeIndustrialSearchEvidence(item.grade ?? ""));
            const capabilityText = normalizedText(normalizeIndustrialSearchEvidence(capability));
            const namedCompound = /\b(?:sockolet|weldolet|threadolet|reducing tee|equal tee)\b/i.test(normalizeIndustrialSearchEvidence(item.description));
            const credibleLead = strictFastener===true || supplierCatalogueSupportsReview(item, capability) || descriptionMatches(item.description, capability) >= 0.55 ||
              (namedCompound && familyMatch === "MATCH" && Boolean(gradeText) && (" " + capabilityText + " ").includes(" " + gradeText + " "));
            const contactRecord = (evidence.publicContacts ?? evidence.contacts) as Record<string, unknown> | undefined;
            const contacts = normalizePublicContacts(contactRecord ?? null);
            const rawContactCheck = contactRecord?.contactCheckStatus;
            const contactCheckStatus = rawContactCheck === "CHECKED" || rawContactCheck === "INCOMPLETE" || rawContactCheck === "NOT_CHECKED"
              ? rawContactCheck : null;

            const safeOfficialContactUrl = (link: unknown) => {
              if (typeof link !== "string") return null;
              try {
                const a = new URL(sourceUrl ?? ""), b = new URL(link);
                if (!["https:", "http:"].includes(b.protocol) || b.username || b.password ||
                  a.hostname.replace(/^www\./i, "") !== b.hostname.replace(/^www\./i, "")) return null;
                b.hash = "";
                return b.toString();
              } catch { return null; }
            };
            const contactLinks = contacts.contactLinks.map(safeOfficialContactUrl)
              .filter((link): link is string => Boolean(link)).slice(0, 3);
            const publishedUnverified = Array.isArray(contactRecord?.observedUnverifiedEmails)
              ? contactRecord.observedUnverifiedEmails.filter((address): address is string => typeof address === "string" && validEmail(address) !== null)
              : [];
            const emailSources = contactRecord?.emailSourceUrls;
            const verifiedPublicEmail = preferredContactEmail(contacts);
            const publishedEmailSources = emailSources && typeof emailSources === "object" && !Array.isArray(emailSources)
              ? emailSources as Record<string, unknown> : {};
            const officialContactUrl = verifiedPublicEmail ? safeOfficialContactUrl(publishedEmailSources[verifiedPublicEmail]) : null;
            const receivedPages = Array.isArray(evidence.contactProvenance) ? evidence.contactProvenance : [];
            const contactEmail = verifiedPublicEmail && officialContactUrl && hasOfficialOutreachContact({
              supplierWebsite:sourceUrl, supplierDomain:null, email:verifiedPublicEmail, capabilityUrl:sourceUrl,
              contact:{hasPublicEmail:true,contactCheckStatus,verificationStatus:"VERIFIED_PUBLIC_EMAIL",
                officialContactUrl,verifiedEmail:verifiedPublicEmail,pages:receivedPages},
            }) ? verifiedPublicEmail : null;
            const contactClassification = classifyContactMethod({
              contacts,
              priceOnRequest: evidence.priceOnRequest === true || candidate.priceText == null,
              hasContactForm: contactRecord?.hasContactForm === true,
              siteStatus:
                contactRecord?.siteStatus === "INACCESSIBLE" ||
                contactRecord?.siteStatus === "BLOCKED" ||
                contactRecord?.siteStatus === "ROBOTS"
                  ? contactRecord.siteStatus
                  : "OK",
            });
            const contactStatus: ContactMethodStatus = contactEmail ? "VERIFIED_EMAIL" : contactClassification.status;
            const hasPublicEmail = Boolean(verifiedPublicEmail);
            const hasPublishedEmail = hasPublicEmail || publishedUnverified.length > 0;
            const contactProvenance = {
              sourceUrl,
              retrievedAt: contacts.retrievedAt ?? now.toISOString(),
              verificationStatus: contactEmail ? "VERIFIED_PUBLIC_EMAIL" : contactStatus,
              provenance: contacts.provenance,
              pages: receivedPages,
              verifiedEmail: contactEmail,
              siteStatus: contactRecord?.siteStatus ?? null,
              contactCheckStatus,
              hasPublishedEmail,
              hasPublicEmail,
              hasContactForm: contactRecord?.hasContactForm === true,
              hasPublicPhone: contacts.phones.length > 0,
              officialContactUrl,
            };
            const mismatch = anchorCapabilityMismatch(item.description,observedProductPage ? capability : "",candidate.title) ??
              (catalogue && (!observedProductPage || !bodyCatalogueCapabilityMatches(catalogue, capability))
              ? "Catalogue lead; verify the exact manufacturer and part number on the official product page first." : null) ??
              valveListingConflict(item, { title: candidate.title, url: sourceUrl }) ??
              conflictingFlangeEvidence(item.description, capability) ??
              (familyMatch === "MISMATCH" ? "Offered fitting type conflicts with the request." :
                dimensionMatch === "MISMATCH" ? "Offered run and branch size do not match the request." : null) ??
              await offeredSpecMismatch(item, { ...offeredSpec, ...(secondarySize ? { size: null } : {}) }, capability) ??
              (valvePressureNeedsConfirmation({ requestedDescription: item.description, requestedPressure: item.pressureRating, offeredEvidence: capability }) ?
                "Catalogue lead; the requested valve pressure class needs exact confirmation before outreach." : null) ??
              ((dimensionMatch === "UNCONFIRMED" || familyMatch === "UNCONFIRMED") ? "Catalogue lead; run and branch sizes need confirmation before outreach." : null) ??
              (observedProductPage ? missingPublicCapability({ ...item, size:dimensionMatch === "MATCH" ? null : primarySize }, offeredSpec, capability) : "Catalogue lead; the original supplier product page was not verified.");
            if (mismatch) {
              evidenceOut.push({
                supplierId: null,
                supplierName: displayName,
                source: "SEARCH",
                qualified: false,
                reason: mismatch,
                evidenceJson: {
                  detail: `Fresh search result: ${displayName}`, sourceUrl,
                  ...(mismatch.startsWith("Catalogue lead;") &&
                    publicCatalogueUrl && credibleLead ? {
                      reviewLead: true, contactStatus, contactCheckStatus, contactLinks,
                      contactProvenance, supplierEmail: preferredContactEmail(contacts),
                    } : {}),
                },
              });
              continue;
            }
            const proposedEmail = validEmail(contactEmail);
            const observation = exactOfficialObservation({
              sourceUrl, observedProductAt, capabilityText: capability, email: proposedEmail, contact: contactProvenance,
            }, sourcingNow());
            const email = observation?.email;
            if (!email || !observation) {
              if(observedProductPage&&publicCatalogueUrl&&credibleLead){
                // A currently published or contradictory address is a live
                // evidence conflict, not a finished search for an absent contact.
                const pageReportsAddress=receivedPages.some(page=>page?.status==="PUBLIC_PAGE" &&
                  Array.isArray(page.emails) && page.emails.some((address:unknown)=>typeof address==="string"&&validEmail(address)));
                const contactChecked=contactCheckStatus==="CHECKED"&&contactProvenance.siteStatus!=="BLOCKED" &&
                  contactProvenance.siteStatus!=="INACCESSIBLE"&&contactProvenance.siteStatus!=="ROBOTS" &&
                  observedProductAt&&isCurrentWebEvidenceTime(new Date(observedProductAt),sourcingNow());
                if(contactChecked&&!hasPublishedEmail&&!pageReportsAddress)checkedProductWithoutContact=true;
                else contactNeedsRecheck=true;
              }
              const reason =
                proposedEmail ? "Catalogue lead; current product and address observations need verification before outreach." :
                hasPublishedEmail ? "Published business email needs verification before sending." :
                contactCheckStatus === "NOT_CHECKED" ? "Business email not checked for this catalogue lead." :
                contactCheckStatus === "INCOMPLETE" ? "Business email check was incomplete." :
                contactStatus === "PRICE_ON_REQUEST"
                  ? "Price on request; no valid email contact is recorded."
                  : contactClassification.reason || "No valid email contact is recorded.";
              evidenceOut.push({
                supplierId: null,
                supplierName: displayName,
                source: "SEARCH",
                qualified: false,
                reason,
                contactStatus,
                evidenceJson: {
                  detail: `Fresh search result: ${displayName}`,
                  sourceUrl,
                  priceOnRequest: true,
                  contactStatus,
                  contactProvenance,
                  ...(publicCatalogueUrl && credibleLead ? { reviewLead: true } : {}),
                  contactLinks,
                  contactCheckStatus,
                },
              });
              continue;
            }
            let supplier = await db.supplier.findFirst({
              where: {
                OR: [
                  { email: { equals: email, mode: "insensitive" } },
                  { contacts: { some: { email: { equals: email, mode: "insensitive" } } } },
                ],
              },
              select: supplierSelect,
            });
            if (!supplier) {
              const prospectName = String(candidate.supplierName ?? candidate.title ?? "").trim();
              if (!prospectName) continue;
              try {
                const created = await db.supplier.create({
                  data: {
                    organizationId: getTenantId() ?? "__unset__",
                    name: prospectName,
                    email,
                    status: "ACTIVE",
                    identityStatus: "UNVERIFIED",
                    website: candidate.sourceUrl ?? (evidence.sourceUrl as string | undefined) ?? null,
                    discoveredFromUrl: candidate.sourceUrl ?? (evidence.sourceUrl as string | undefined) ?? null,
                    discoveredAt: now,
                    notes: "Discovered from fresh search; unverified.",
                  },
                  select: supplierSelect,
                });
                supplier = created as unknown as typeof supplier;
              } catch {
                supplier = await db.supplier.findFirst({
                  where: { email: { equals: email, mode: "insensitive" } },
                  select: supplierSelect,
                });
                if (!supplier) continue;
              }
            }
            // Persist contact provenance on the supplier contact row (create once
            // per email) so operators can see the exact source URL and time.
            if (!supplier) continue;
            const supplierRow = supplier;
            const existingContact = await db.supplierContact.findFirst({
              where: { supplierId: supplierRow.id, email: { equals: email, mode: "insensitive" } },
              select: { id: true },
            });
            if (!existingContact) {
              await db.supplierContact.create({
                data: {
                  organizationId: getTenantId() ?? "__unset__",
                  supplierId: supplierRow.id,
                  name: "Public contact",
                  role: "SALES",
                  email,
                  phone: contacts.phones[0] ?? null,
                  whatsapp: contacts.phones[0] ?? null,
                  sourceUrl: officialContactUrl,
                  retrievedAt: observation.checkedAt,
                  isPrimary: true,
                },
              }).catch(() => undefined);
            }
            await consider({
              supplier: supplierRow as unknown as SupplierRow,
              source: "SEARCH",
              score: 0.7,
              detail: `Fresh search result: ${candidate.supplierName ?? "listing"}`,
              sourceUrl,
              priceOnRequest: true,
              capabilityText: capability,
              observedProductPage,
              observedProductAt,
              contactProvenance,
              listingTitle: candidate.title,
              offeredSpec,
            });
            const lastEvidence = evidenceOut[evidenceOut.length - 1];
            if (lastEvidence && lastEvidence.source === "SEARCH" && lastEvidence.supplierId === supplierRow.id) {
              lastEvidence.evidenceJson = {
                ...(lastEvidence.evidenceJson as Record<string, unknown>),
                contactStatus,
                contactProvenance,
              };
            }
          }
        }
        if (result.status !== "OK" || !result.candidates.length) {
          // Record explicit provider outcomes (FAILED / SKIPPED / NOT_CONFIGURED)
          // as evidence so recovery and attempts are visible and auditable.
          evidenceOut.push({
            supplierId: null,
            supplierName: "search-provider",
            source: "SEARCH",
            qualified: false,
            reason: `Fresh search ${result.status.toLowerCase().replaceAll("_", " ")}: ${result.note ?? "no usable result"}`,
            evidenceJson: { status: result.status, queries: result.queries },
          });
          await writeAudit({
            action: "sourcing.discovery_provider_outcome",
            entityType: "EnquiryItem",
            entityId: item.id,
            actorLabel: "sourcing-discovery",
            meta: { status: result.status, note: result.note ?? null, queries: result.queries?.length ?? 0 },
          }).catch(() => undefined);
        }

      }
      // Reserve one ordinary-query slot for possible recovery; never raise the
      // configured query count. At most one recovery attempt per enquiry line.
      const alreadyGoverned = input.existingEvidence.some((row) => {
        if (row.source !== "SEARCH" || row.supplierName !== "sourcing-governor") return false;
        return parseJson<{ governor?: boolean }>(row.evidenceJson, {}).governor === true;
      });
      const reserveLast = maxSearchQueries >= 2 && queries.length >= 2 && !alreadyGoverned;
      const baselineQueries = reserveLast ? queries.slice(0, -1) : queries;
      const baseline = input.hostedListings?.length ? await (await import("../procurement/hostedLeadBridge")).inspectHostedListings(input.hostedListings,context) : await webSearchAdapter.search(baselineQueries, { ...context, researchBudget: await discoverySearchBudget(policy.organizationId, input.enquiry.id, item.id) });
      const evidenceStart = evidenceOut.length;
      await qualifySearchResult(baseline);
      if(input.hostedListings?.length){const checked=baseline as SearchResult & {completedHostedInspection?:CompletedHostedInspection};completedHostedInspection=checked.completedHostedInspection;}
      if (!input.hostedListings?.length && reserveLast && bySupplier.size < competitionTarget &&
          !baseline.budgetStopped && (baseline.status === "OK" || baseline.status === "PARTIAL")) {
        const reason = classifyGovernorNeed(baseline.candidates.length, evidenceOut.slice(evidenceStart));
        // Native Sol chose this bounded evidence-research tool. Its own Astra
        // exception investigator is the decision-maker; this shared adapter
        // must not invoke the obsolete independent advisory/gateway model.
        // Existing deterministic alternate query remains within the same
        // authorized public search budget and does not create any authority.
        let plan: GovernorPlan | null = reason && !input.nativeResearch ? await planGovernorRecovery({ item: { ...item, size: primarySize, secondarySize }, country, reason, enquiryId: input.enquiry.id, runBudget: input.governorBudget }) : null;
        const queryKey = (query: string) => query.toLowerCase().replace(/\s+/g, " ").trim();
        if (plan?.status === "RECOVERY_SEARCH" && baselineQueries.map(queryKey).includes(queryKey(plan.query))) {
          plan = { status: "MODEL_DECLINED" };
        }
        const nextQuery = plan?.status === "RECOVERY_SEARCH" ? plan.query : queries[queries.length - 1];
        const initialQualified = bySupplier.size;
        let outcome: GovernorOutcome | null = null;
        try {
          const followup = await webSearchAdapter.search([nextQuery], { ...context, researchBudget: await discoverySearchBudget(policy.organizationId, input.enquiry.id, item.id) });
          await qualifySearchResult(followup);
          if (plan?.status === "RECOVERY_SEARCH") {
            outcome = followup.budgetStopped ? "BUDGET_BLOCKED"
              : bySupplier.size > initialQualified ? "CANDIDATE_PASSED_SEARCH_CHECKS"
              : followup.status === "OK" || followup.status === "PARTIAL" ? "NO_QUALIFIED_SUPPLIER" : "SEARCH_UNAVAILABLE";
          }
        } catch (error) {
          if (plan?.status === "RECOVERY_SEARCH") outcome = "SEARCH_UNAVAILABLE";
          throw error;
        } finally {
          if (plan && reason) evidenceOut.push(governorEvidence(plan, reason, outcome));
        }
      }
      // Do not freeze provider failures, throttles, incomplete checks or a
      // directory/spec-only guess. A completed current catalogue/contact pass
      // with zero eligible recipients is a quiet recorded disposition.
      if(completeFreshChecks&&checkedProductWithoutContact&&!contactNeedsRecheck&&bySupplier.size===0){
        ordinaryNoContact={version:1,scope:ordinaryScope,checkedAt:now.toISOString()};
      }
      nativeResearchComplete=completeFreshChecks&&!contactNeedsRecheck;
    } catch (error) {
      completedHostedInspection=undefined;
      // Record the failure but don't block discovery
      evidenceOut.push({
        supplierId: null,
        supplierName: "search-provider",
        source: "SEARCH",
        qualified: false,
        reason: `Fresh search failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`,
        evidenceJson: { error: String(error) },
      });
      await writeAudit({
        action: "sourcing.discovery_provider_outcome",
        entityType: "EnquiryItem",
        entityId: item.id,
        actorLabel: "sourcing-discovery",
        meta: { status: "FAILED", error: error instanceof Error ? error.message.slice(0, 200) : "unknown" },
      }).catch(() => undefined);
    }
  }

  // 5. Merge aliases that share the same canonical contact email. Prefer an
  // approved vendor, then the highest score, then the stable supplier id.
  const byEmail = new Map<string, QualifiedCandidate[]>();
  for (const candidate of bySupplier.values()) {
    const list = byEmail.get(candidate.supplierEmail) ?? [];
    list.push(candidate);
    byEmail.set(candidate.supplierEmail, list);
  }
  const qualified: QualifiedCandidate[] = [];
  for (const [email, aliases] of byEmail) {
    aliases.sort(
      (a, b) =>
        Number(b.vendorType === "APPROVED") - Number(a.vendorType === "APPROVED") ||
        b.score - a.score ||
        a.supplierId.localeCompare(b.supplierId),
    );
    const winner = aliases[0];
    qualified.push(winner);
    for (const alias of aliases.slice(1)) {
      evidenceOut.push({
        supplierId: alias.supplierId,
        supplierName: alias.supplierName,
        source: alias.sources[0] ?? "INTERNAL_CATALOG",
        qualified: false,
        reason: `Duplicate contact (${email}) of supplier ${winner.supplierName}.`,
        evidenceJson: { aliasOf: winner.supplierId, email },
      });
    }
  }
  qualified.sort((a, b) => b.score - a.score || a.supplierId.localeCompare(b.supplierId));

  await writeAudit({
    action: "sourcing.line_discovered",
    entityType: "EnquiryItem",
    entityId: item.id,
    actorLabel: "sourcing-discovery",
    meta: {
      line: item.lineNo,
      qualified: qualified.length,
      evidence: evidenceOut.length,
      excluded: evidenceOut.filter((entry) => entry.qualified === false).length,
    },
  }).catch(() => undefined);
  void policy;
  return { qualified, evidence: evidenceOut, ordinaryNoContact: qualified.length?null:ordinaryNoContact, nativeResearchComplete:nativeResearchComplete||qualified.length>0, ...(!qualified.length&&completedHostedInspection?{completedHostedInspection}:{}) };
}

export function nativeDiscoveryScopeDigest(r:{id:string;sourceKey:string|null;sourceRef:string|null;description:string;quantity:number|null;unit:string|null;extractedJson:string|null;matchedStockJson:string|null},sourceId:string,sourceVersion:string){
  return createHash("sha256").update(JSON.stringify(["native-discovery-row:v1",sourceId,sourceVersion,r.id,r.sourceKey,r.sourceRef,r.description,r.quantity,r.unit,r.extractedJson,r.matchedStockJson])).digest("hex");
}
export async function discoverEnquiryLines(enquiryId: string, options: { maxItemsOverride?: number; lineIds?: readonly string[]; hostedListings?:ReadonlyMap<string,readonly string[]>; nativeResearch?: { allowPublic: boolean; sourceId?: string; sourceVersion?: string; deadlineAt?:number } } = {}): Promise<{
  lines: DiscoveredLine[];
  capBound: boolean;
  unprocessed: Array<{ enquiryItemId: string; lineNo: number; reason: string }>;
}> {
  const policy = await db.sourcingPolicy.findFirst();
  if (!policy) throw new Error("Sourcing policy not found.");
  const normalizedPolicy = {
    ...policy,
    maxOrderValueAed: policy.maxOrderValueAed == null ? null : Number(policy.maxOrderValueAed),
    maxEnquiryExposureAed: policy.maxEnquiryExposureAed == null ? null : Number(policy.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
  const now = sourcingNow();
  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: {
      items: { where: { retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] },
    },
  });
  if (!enquiry) throw new Error("Enquiry not found.");
  // An explicit, empty allowlist is a no-op; never interpret it as all lines.
  const target = options.lineIds === undefined ? null : new Set(options.lineIds);

  // Cancel any pending/queued jobs for lines beyond the hard cap; record exact balance.
  const unprocessed: Array<{ enquiryItemId: string; lineNo: number; reason: string }> = [];
  const cap = Math.max(1, Math.min(options.maxItemsOverride ?? 50, normalizedPolicy.maxItemsPerEnquiry));
  const activeItems = enquiry.items;
  // Apply the organization cap to the original enquiry order, not the subset.
  const withinCap = activeItems.slice(0, cap).filter((item) => target === null || target.has(item.id));
  await ensureDiscoveryRecords(enquiryId, target === null ? undefined : withinCap.map((item) => item.id));
  for (const item of activeItems.slice(cap)) {
    if (target !== null && !target.has(item.id)) continue;
    const reason = `Organization hard cap of ${cap} lines per enquiry reached; ${activeItems.length - cap} line(s) are unprocessed.`;
    unprocessed.push({ enquiryItemId: item.id, lineNo: item.lineNo, reason });
    // The automatic whole-enquiry scan owns hard-cap status mutations.
    if (target !== null) continue;
    await db.sourcingDiscoveryLine.updateMany({
      where: { enquiryId, enquiryItemId: item.id },
      data: { status: "SKIPPED", resultJson: stringifyJson({ reason, hardCap: cap }), completedAt: now },
    });
  }
  if (target !== null && withinCap.length === 0) return { lines: [], capBound: unprocessed.length > 0, unprocessed };
  await db.sourcingEvent.create({
    data: {
      enquiryId,
      type: "discovery.started",
      payloadJson: stringifyJson({
        activeLines: activeItems.length,
        ...(target === null ? {} : { selectedLines: withinCap.length }),
        cap,
        unprocessed: unprocessed.length,
        simulatedClock: now.toISOString(),
      }),
    },
  });

  const excludedIdentifiers = new Set(
    (await db.excludedContact.findMany({ select: { identifier: true } })).map((row) => row.identifier.toLowerCase()),
  );

  const results: DiscoveredLine[] = [];
  const governorBudget = createGovernorRunBudget();
  const rasterFor=(row:{extractedJson:string|null})=>parseJson<{procurementEvidence?:{tableId?:string;raster?:{sha256:string;cells?:[string,string,string,string]};rowNumber:number;sourceDocumentId:string}}>(row.extractedJson,{})?.procurementEvidence;
  const orderedRaster=withinCap.some(row=>rasterFor(row)?.tableId===orderedPngTableId) ? await currentOrderedPngScope(enquiry).catch(()=>null) : null;
  for (const [offset,rawItem] of withinCap.entries()) {
    // Return a durable completed-prefix result before another potentially slow
    // native public provider call. A line already in flight is never aborted or
    // automatically replayed here; remaining physical IDs are explicitly pending.
    if(options.nativeResearch?.allowPublic&&offset>0&&Number.isFinite(options.nativeResearch.deadlineAt)&&Date.now()>=options.nativeResearch.deadlineAt!){
      for(const pending of withinCap.slice(offset))unprocessed.push({enquiryItemId:pending.id,lineNo:pending.lineNo,reason:"Native research checkpoint; not attempted in this batch."});
      break;
    }
    let item = rawItem;
    const unit = procurementUnit(item.unit);
    const readinessMissing = parseJson<string[]>(item.missingFields, []);
    const visualReview = parseJson<{ rowReview?: { flags?: string[]; reviewed?: boolean } }>(item.extractedJson, {}).rowReview;
    const visualHold = visualReview?.flags?.includes("governor_visual_source_needs_review") &&
      !(item.reviewStatus === "CONFIRMED" && item.specConfirmedAt && visualReview.reviewed);
    const buyerGap = buyerSpecificationGap(item);
    const gasketHold = requisitionGasketDiscoveryHeld(item);
    const raster=rasterFor(item);
    const cells=raster?.raster?.cells;
    const rasterHold=raster?.tableId===orderedPngTableId && (!orderedRaster || raster.raster?.sha256!==orderedRaster.sha256 ||
      raster.sourceDocumentId!==orderedRaster.attachmentId || !Number.isInteger(raster.rowNumber) || raster.rowNumber<1 || raster.rowNumber>orderedRaster.count ||
      !cells || cells[0]!==String(raster.rowNumber) || cells[1]!==item.description ||
      !/^[0-9,]+$/.test(cells[2]) || Number(cells[2].replace(/,/g,""))!==Number(item.quantity) || procurementUnit(cells[3])!==unit);
    if(rasterHold){
      const reason="The retained original no longer matches this ordered image table. No sourcing was attempted.";
      await db.sourcingDiscoveryLine.update({where:{enquiryId_enquiryItemId:{enquiryId,enquiryItemId:item.id}},
        data:{status:"SKIPPED",resultJson:stringifyJson({action:"NONE",reason}),completedAt:now}});
      results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"NONE",reason,qualified:[],evidenceCount:0});
      continue;
    }
    const unsafeSource = Boolean(buyerGap) || visualHold || gasketHold ||
      item.reviewStatus === "REJECTED" ||
      !unit ||
      item.quantity == null ||
      item.quantity <= 0 ||
      readinessMissing.some((field) => /^(?:quantity|unit)$/i.test(field));
    const identityGap=readinessMissing.some(field=>/^(?:product identity|product type)$/i.test(field));
    const optionScope={organizationId:enquiry.organizationId,enquiryId,lineId:item.id,policy:normalizedPolicy,excluded:excludedIdentifiers,now};
    const optionSource=!unsafeSource && optionsDiscoveryAllowed(normalizedPolicy) && isRequestedOptionsCandidate(item)
      ? await readSourceOptionForDiscovery(db,optionScope) : null;
    const needsClarification=unsafeSource || (identityGap || item.reviewStatus==="NEEDS_CLARIFICATION") && !optionSource;
    if (buyerGap?.kind==="shellac-container" && !visualHold && !gasketHold && item.reviewStatus!=="REJECTED") {
      const research=await findBuyerWordingResearch(enquiry,item,excludedIdentifiers,now);
      if (research) {
        const reason=research.leads.length
          ? "Workspace supplier leads use the buyer’s wording. Variant, stock and exact offer remain unverified; no RFQ is queued."
          : "No matching workspace supplier leads for the original wording. Exact match and supplier outreach remain unverified.";
        await db.sourcingDiscoveryLine.update({
          where:{enquiryId_enquiryItemId:{enquiryId,enquiryItemId:item.id}},
          data:{status:"SKIPPED",resultJson:stringifyJson({action:"RESEARCH_ONLY",reason,research,qualified:[]}),completedAt:now},
        });
        results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"RESEARCH_ONLY",reason,
          qualified:[],evidenceCount:research.leads.length});
        continue;
      }
    }
    if (needsClarification) {
      const reason = gasketHold ? requisitionGasketHandoffHold
        : buyerGap ? "Wait for buyer clarification on the item or order basis. Do not source this row yet."
        : visualHold ? "Verify the AI-read product against the original image before sourcing." : `Line requires clarification before outreach: ${
        readinessMissing.length > 0 ? readinessMissing.join(", ") : "quantity or unit is missing"
      }.`;
      await db.sourcingDiscoveryLine.update({
        where: { enquiryId_enquiryItemId: { enquiryId, enquiryItemId: item.id } },
        data: { status: "SKIPPED", resultJson: stringifyJson({ reason }), completedAt: now },
      });
      results.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        action: "CLARIFY",
        reason,
        qualified: [],
        evidenceCount: 0,
      });
      continue;
    }

    // Always recheck stock freshness and current reservations before deciding
    // whether a line needs sourcing at all.
    // A native Responses stock observation owns matchedStockJson
    // ({ engine: "RESPONSES", sourceVersion, coverage }). The legacy inventory
    // check writes a different JSON shape and would erase that scoped coverage,
    // so discovery leaves such lines to the Responses observation (whose own
    // freshness window is enforced by the shortlist checks).
    const responsesOwnedStock = Boolean(item.sourceKey?.startsWith("responses:")) &&
      parseJson<{ engine?: string }>(item.matchedStockJson, {}).engine === "RESPONSES";
    const sourceCompany=responsesOwnedStock?await db.organization.findUnique({where:{id:enquiry.organizationId},select:{inventoryMode:true}}):null;
    const sourceFirstRequired=responsesOwnedStock&&(sourceCompany?.inventoryMode==="SOURCING_FIRST"||parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS);
    const sourceScope=sourceFirstRequired?(await db.$transaction(tx=>import("../procurement/responsesAgent").then(m=>m.caseRequestSource(tx,enquiry.organizationId,{enquiryId,jobId:"",workerId:"",attempt:0})))).data:null;
    const sourceIntent=sourceScope?.allowNonbindingRfq&&!sourceScope.repairResearchOnly?sourceFirstSourcingIntent(item,{org:enquiry.organizationId,enquiryId,sourceId:sourceScope.sourceId,sourceVersion:sourceScope.sourceVersion,inventoryMode:sourceCompany?.inventoryMode}):null;
    if(sourceFirstRequired&&!sourceIntent){
      const reason="Current source-first demand, permission or quantity changed; no supplier search was attempted.";
      await db.sourcingDiscoveryLine.update({where:{enquiryId_enquiryItemId:{enquiryId,enquiryItemId:item.id}},data:{status:"SKIPPED",resultJson:stringifyJson({action:"CLARIFY",reason}),completedAt:now}});
      results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"CLARIFY",reason,qualified:[],evidenceCount:0});continue;
    }
    if (!responsesOwnedStock && (item.inventoryStatus === "UNCHECKED" || item.stockIsStale || !item.inventoryCheckedAt || item.inventoryCheckedAt.getTime() < now.getTime() - 24 * 60 * 60 * 1000)) {
      try {
        const checked = await applyInventoryCheck(item.id);
        if (checked?.item) item = { ...item, ...checked.item };
      } catch (error) {
        await writeAudit({
          action: "sourcing.stock_check_failed",
          entityType: "EnquiryItem",
          entityId: item.id,
          actorLabel: "sourcing-discovery",
          meta: { error: error instanceof Error ? error.message.slice(0, 200) : "unknown" },
        });
      }
    }
    // Re-evaluate against current stock and our simulated clock. If the stored
    // check is stale relative to the sourcing clock, treat stock as unknown.
    const checkedAtFresh =
      item.inventoryCheckedAt != null &&
      !item.stockIsStale &&
      now.getTime() - (item.inventoryCheckedAt?.getTime() ?? 0) <= 8 * 24 * 60 * 60 * 1000 + 60_000;
    const effectiveItem = checkedAtFresh
      ? item
      : { ...item, stockIsStale: true, matchedProductId: null, quantityFromStock: 0, inventoryStatus: "UNCHECKED" };
    if (optionSource) {
      let optionObservations=0;
      let shortlist:Awaited<ReturnType<typeof collectSourceOptionsObservations>>["shortlist"]=[];
      let providerOutcome="PROVIDER_FAILED";let researchScope:string|undefined;
      let providerUsage:Awaited<ReturnType<typeof collectSourceOptionsObservations>>["providerUsage"];
      let recoveryProviderUsage:typeof providerUsage;
      let previousLookupHeld=false;
      let optionStock:Awaited<ReturnType<typeof collectSourceOptionsObservations>>["stock"];
      try {
        const research=await collectSourceOptionsObservations({...optionScope,source:optionSource,inventory:effectiveItem,now:sourcingNow()});
        optionObservations=research.eligible;shortlist=research.shortlist;providerOutcome=research.providerOutcome;optionStock=research.stock;researchScope=research.researchScope;
        providerUsage=research.providerUsage;recoveryProviderUsage=research.recoveryProviderUsage;previousLookupHeld=research.previousLookupHeld===true;
      } catch {
        await writeAudit({action:"sourcing.options_discovery_failed",entityType:"EnquiryItem",entityId:item.id,
          actorLabel:"sourcing-discovery",meta:{mode:"options_only"}}).catch(()=>undefined);
      }
      if(providerOutcome==="COVERED"&&optionStock?.inventoryStatus==="AVAILABLE"){
        const reason="Current warehouse stock covers this buyer's configured SKU for nonbinding sourcing; no supplier research or order was started.";
        await db.sourcingDiscoveryLine.update({where:{enquiryId_enquiryItemId:{enquiryId,enquiryItemId:item.id}},data:{status:"DONE",resultJson:stringifyJson({action:"NONE",reason,scope:"OPTIONS_ONLY",inventoryStatus:"AVAILABLE",stockQty:optionStock.quantityFromStock,toSource:0}),completedAt:now}});
        results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"NONE",reason,qualified:[],evidenceCount:0});continue;
      }
      const reason=optionObservations ? "First-party supplier capability and contact collected for options only; stock and exact matches are unconfirmed."
        : shortlist.some(lead=>lead.researchDomain) ? "New supplier websites were found; these are research leads, not approved recipients. No RFQ is queued."
        : shortlist.length ? "Workspace supplier history is available; current capability and contact still need verification. No RFQ is queued."
        : "No current first-party supplier option was verified. Stock and product match remain unconfirmed.";
      if(previousLookupHeld){
        results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"OPTIONS_DISCOVERY",reason,qualified:[],evidenceCount:0});
        continue;
      }
      const outcome={action:"OPTIONS_DISCOVERY",reason,qualified:[],optionObservations,shortlist,providerOutcome,researchScope,providerUsage,recoveryProviderUsage,inventoryStatus:optionStock?.inventoryStatus??"UNCHECKED",stockQty:optionStock?.matchedProductId?optionStock.quantityFromStock:null,toSource:optionStock?.matchedProductId?optionStock.quantityToSource:null};
      const key={enquiryId_enquiryItemId:{enquiryId,enquiryItemId:item.id}};
      const token=optionRecoveryToken(enquiry.organizationId,enquiryId,optionSource.brief,normalizedPolicy,providerOutcome);
      if(token)await db.$transaction(async tx=>{
        const job=await enqueueOptionRecovery(tx,enquiry.organizationId,token,now);
        const current=job.created?null:await tx.backgroundJob.findFirst({where:{id:job.id,organizationId:enquiry.organizationId},select:{status:true}});
        const scheduled=job.created||["PENDING","QUEUED","PROCESSING","RETRYING"].includes(current?.status??"");
        await tx.sourcingDiscoveryLine.update({where:key,data:{status:"SKIPPED",resultJson:stringifyJson({...outcome,retryKey:optionRecoveryKey(enquiry.organizationId,token),retryDisposition:scheduled?"SCHEDULED":"RETRY_EXHAUSTED"}),completedAt:now}});
      });else await db.sourcingDiscoveryLine.update({where:key,data:{status:"SKIPPED",resultJson:stringifyJson(outcome),completedAt:now}});
      results.push({enquiryItemId:item.id,lineNo:item.lineNo,description:item.description,action:"OPTIONS_DISCOVERY",reason,
        qualified:[],evidenceCount:optionObservations});
      continue;
    }
    const [current] = sourceIntent?[effectiveItem]:await currentInventoryCoverage([effectiveItem]);
    const coverage = sourceIntent?{fromStock:0,toSource:sourceIntent.quantity,status:"UNCHECKED"}:inventoryCoverage(current);
    const toSource = coverage.toSource;

    if (toSource == null || toSource <= 0) {
      const resultPayload = {
        action: "NONE",
        reason: "Covered by verified eligible stock.",
        stockQty: coverage.fromStock,
        toSource: 0,
        inventoryStatus: coverage.status,
        stockFresh: checkedAtFresh,
        stockMatchStatus: item.stockMatchStatus,
      };
      await db.sourcingDiscoveryLine.update({
        where: { enquiryId_enquiryItemId: { enquiryId, enquiryItemId: item.id } },
        data: { status: "DONE", resultJson: stringifyJson(resultPayload), completedAt: now },
      });
      results.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        action: "NONE",
        qualified: [],
        evidenceCount: 0,
      });
      continue;
    }

    const [existingEvidence,priorDiscovery] = await Promise.all([
      db.sourcingCandidateEvidence.findMany({
        where: { enquiryId, enquiryItemId: item.id },
        select: { supplierId: true, supplierName: true, source: true, qualified: true, reason: true, evidenceJson: true, createdAt: true },
      }),
      db.sourcingDiscoveryLine.findFirst({where:{organizationId:enquiry.organizationId,enquiryId,enquiryItemId:item.id},select:{resultJson:true}}),
    ]);
    const discovered = await discoverForLine({
      hostedListings: options.hostedListings?.get(item.id),
      nativeResearch: options.nativeResearch,
      enquiry: {
        id: enquiry.id,
        publicRef: enquiry.publicRef,
        rawText: enquiry.rawText,
        currency: enquiry.currency,
        deliveryLocation: enquiry.deliveryLocation,
        deliveryDate: enquiry.deliveryDate,
        responseDeadline: enquiry.responseDeadline,
        extractedJson: enquiry.extractedJson,
      },
      item: {
        ...effectiveItem,
        description: item.description,
        category: item.category,
        brand: item.brand,
        size: item.size,
        material: item.material,
        grade: item.grade,
        pressureRating: item.pressureRating,
        schedule: item.schedule,
        standard: item.standard,
        quantity: item.quantity,
        unit: item.unit,
        fastenerSpecJson: item.fastenerSpecJson,
        industrialSpecJson: item.industrialSpecJson,
      },
      previousNoContact:parseJson<{ordinaryNoContact?:unknown}|null>(priorDiscovery?.resultJson,null)?.ordinaryNoContact,
      toSource,
      policy: normalizedPolicy,
      now,
      excludedIdentifiers,
      governorBudget,
      existingEvidence,
    });

    // Persist evidence rows idempotently per run (append-only audit trail is fine,
    // but avoid unbounded duplicates on replay by keying on supplier+source+detail).
    const evidenceKey = (id: unknown, source: unknown, qualified: unknown, reason: unknown, json: string) => {
      const proof = parseJson<{ sourceUrl?: string; status?: string; detail?: string; error?: string; reviewLead?: boolean;
        contactProvenance?: { contactCheckStatus?: string; hasPublishedEmail?: boolean; hasPublicEmail?: boolean; hasContactForm?: boolean; hasPublicPhone?: boolean; verifiedEmail?: string | null; officialContactUrl?: string | null } }>(json, {});
      const contact = proof.contactProvenance;
      return JSON.stringify([id, source, qualified === true, proof.reviewLead === true, proof.sourceUrl ?? null, proof.status ?? reason ?? null, proof.detail ?? proof.error?.slice(0, 120) ?? null,
        contact?.contactCheckStatus ?? null, contact?.hasPublishedEmail === true, contact?.hasPublicEmail === true, contact?.hasContactForm === true, contact?.hasPublicPhone === true,
        normalizeOutreachEmail(contact?.verifiedEmail), verifiedPageKey(contact?.officialContactUrl)]);
    };
    const existingKeys = new Set(
      existingEvidence.map((row) => evidenceKey(row.supplierId ?? row.supplierName, row.source, row.qualified, row.reason, row.evidenceJson)),
    );
    for (const row of discovered.evidence) {
      const data = {
        enquiryId,
        enquiryItemId: item.id,
        supplierId: (row.supplierId as string | null) ?? null,
        supplierName: String(row.supplierName ?? ""),
        source: String(row.source ?? "UNKNOWN"),
        qualified: row.qualified === true,
        reason: (row.reason as string | null) ?? null,
        score: Number(row.score ?? (row.qualified ? 0.8 : 0)),
        evidenceJson: stringifyJson(row.evidenceJson ?? {}),
      };
      if (data.source === "SEARCH" && data.qualified) {
        const proof = parseJson<{ sourceUrl?: string; capabilityText?: string; observedProductAt?: string;
          observedProductPage?: boolean; contactProvenance?: Parameters<typeof hasOfficialOutreachContact>[0]["contact"] }>(data.evidenceJson, {});
        const observation = data.supplierId && proof.observedProductPage === true && exactOfficialObservation({
          sourceUrl: proof.sourceUrl, observedProductAt: proof.observedProductAt, capabilityText: proof.capabilityText,
          email: proof.contactProvenance?.verifiedEmail, contact: proof.contactProvenance,
        }, sourcingNow());
        if (!observation || !data.supplierId) continue;
        const id = officialObservationEvidenceId({ enquiryId, enquiryItemId: item.id, supplierId: data.supplierId, observation });
        // Sourcing readers expire web rows by createdAt. Record the original
        // verified observation time, not the time a cached result is replayed.
        await db.sourcingCandidateEvidence.createMany({ data: [{ ...data, id, createdAt: observation.checkedAt }],
          skipDuplicates: true });
        continue;
      }
      const key = evidenceKey(data.supplierId ?? data.supplierName, data.source, data.qualified, data.reason, data.evidenceJson);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      await db.sourcingCandidateEvidence.create({ data });
    }

    const ns=options.nativeResearch,ex=parseJson<{engine?:string;sourceVersion?:string;sourceId?:string}>(item.extractedJson,{});
    const nativeReceipt=ns?.sourceId&&ns.sourceVersion&&ex.engine==="RESPONSES"&&ex.sourceId===ns.sourceId&&ex.sourceVersion===ns.sourceVersion&&item.sourceKey?.startsWith("responses:"+ns.sourceId+":")?{
      sourceId:ns.sourceId,sourceVersion:ns.sourceVersion,complete:discovered.nativeResearchComplete,
      scopeDigest:nativeDiscoveryScopeDigest(item,ns.sourceId,ns.sourceVersion),checkedAt:new Date().toISOString()
    }:undefined;
    const resultPayload = {
      action: "DISCOVER",
      ...(nativeReceipt?{nativeReceipt}:{}),
      ordinaryNoContact:discovered.ordinaryNoContact,
      ...(discovered.completedHostedInspection?{completedHostedInspection:discovered.completedHostedInspection}:{}),
      toSource,
      stockQty: coverage.fromStock,
      inventoryStatus: coverage.status,
      stockFresh: checkedAtFresh,
      stockMatchStatus: item.stockMatchStatus,
      ...(sourceIntent?{stockBasis:SOURCE_FIRST_BASIS,sourceFirstDemandDigest:sourceIntent.demandDigest}:{}),
      qualified: discovered.qualified.map((candidate) => ({
        supplierId: candidate.supplierId,
        supplierName: candidate.supplierName,
        supplierEmail: candidate.supplierEmail,
        vendorType: candidate.vendorType,
        score: candidate.score,
        sources: candidate.sources,
      })),
      providerOutcome: discovered.evidence.filter((row) => row.supplierName === "search-provider")
        .map((row) => {
          const entry = row.evidenceJson as { status?: string; error?: string } | undefined;
          return entry?.status ?? (entry?.error ? "FAILED" : null);
        }).find(Boolean) ?? null,
      exclusionCount: discovered.evidence.filter((row) => row.qualified === false).length,
    };
    await db.sourcingDiscoveryLine.update({
      where: { enquiryId_enquiryItemId: { enquiryId, enquiryItemId: item.id } },
      data: { status: "DONE", resultJson: stringifyJson(resultPayload), completedAt: now, attempts: { increment: 1 } },
    });
    results.push({
      enquiryItemId: item.id,
      lineNo: item.lineNo,
      description: item.description,
      action: "DISCOVER",
      qualified: discovered.qualified,
      evidenceCount: discovered.evidence.length,
      ...(discovered.completedHostedInspection?{completedHostedInspection:discovered.completedHostedInspection}:{}),
    });
  }

  return { lines: results, capBound: unprocessed.length > 0, unprocessed };
}

export {
  parseIndustrialSpecJsonSafe,
  descriptionMatches,
  matchProduct,
  parseFastenerSpecJson,
  addDays,
};
