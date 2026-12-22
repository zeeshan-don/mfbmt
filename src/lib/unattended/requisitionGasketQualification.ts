import { createHash } from "node:crypto";
import { parseJson } from "../json";
import { exactOfficialObservation, officialObservationEvidenceId } from "./officialEvidenceFreshness";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress } from "./outreachShortlist";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export type GasketRequirementsForQualification = {
  product: {seriesLabel: string; npsInLiteral: string; dnLiteral: string; pressureClassExact: string; facing: string; pressureMaxAsWritten?: string | null};
  ringDimensions: {idIn: string; odIn: string; thicknessIn: string};
  construction: {
    windingStrip: {shapeLiteral: string; materialLiteral: string};
    fillerLiteral: string;
    innerRingDesignation: string;
    outerCenteringRingDesignation: string;
    standardLiteral: string;
  };
};
export type GasketQualificationBinding = {
  rowBindingSha256: string;
  specificationSha256: string;
  requirements: GasketRequirementsForQualification;
};

const fields = ["series","nps","dn","flangeClass","facing","id","od","thickness","windingShape","windingMaterial","filler","inner","outer","standard"] as const;
export type GasketField = typeof fields[number];
type GasketFacts = Partial<Record<GasketField, {state:"EXACT"; skuRecordKey:string; value:string} | {state:"AMBIGUOUS"}>>;
type GasketVerdict = { kind: "LEAD" | "MISMATCH" | "EXACT"; missing: GasketField[]; conflicts: GasketField[] };
const unavailable = (): GasketVerdict & { kind: "LEAD" } => ({ kind: "LEAD", missing: [...fields], conflicts: [] });

function requestedValues(s: GasketRequirementsForQualification): Record<GasketField, string> {
  return {
    series:s.product.seriesLabel, nps:s.product.npsInLiteral, dn:s.product.dnLiteral,
    flangeClass:s.product.pressureClassExact, facing:s.product.facing,
    id:s.ringDimensions.idIn, od:s.ringDimensions.odIn, thickness:s.ringDimensions.thicknessIn,
    windingShape:s.construction.windingStrip.shapeLiteral, windingMaterial:s.construction.windingStrip.materialLiteral,
    filler:s.construction.fillerLiteral, inner:s.construction.innerRingDesignation,
    outer:s.construction.outerCenteringRingDesignation, standard:s.construction.standardLiteral,
  };
}

function canonical(field: GasketField, value: unknown): string | null {
  if (typeof value !== "string" || /[\r\n]/.test(value)) return null;
  const v = value.trim().toUpperCase().replace(/\s+/g," ");
  if (!v || v.length > 80) return null;
  switch (field) {
    case "series": return /^[A-Z][A-Z0-9]*(?:[ -][A-Z0-9]+)*$/.test(v) ? v : null;
    case "nps": {
      const fraction = v.match(/^(?:([1-9]\d{0,2}) )?([1-9]\d?)\/([1-9]\d?)$/);
      if (fraction) return Number(fraction[2]) < Number(fraction[3]) ? v : null;
      return /^(?:[1-9]\d{0,2}|0)(?:\.\d{1,5})?$/.test(v) && Number(v)>0 ? v : null;
    }
    case "dn": return /^(?:DN\s*)?[1-9]\d{0,3}$/.test(v) ? v.replace(/^DN\s*/,"") : null;
    // Never treat a list, range, psi, or one member of a dual class as the same RFQ.
    case "flangeClass": return /^[1-9]\d{1,3}(?:\s*\/\s*[1-9]\d{1,3})?$/.test(v) ? v.replace(/\s/g,"") : null;
    case "facing": return /^(?:RF|FF|RTJ)$/.test(v) ? v : null;
    case "id": case "od": case "thickness": {
      if (!/^\d{1,3}(?:\.\d{1,5})?$/.test(v)) return null;
      const [whole, fraction=""] = v.split(".");
      const cleanWhole=whole.replace(/^0+(?=\d)/,""), cleanFraction=fraction.replace(/0+$/,"");
      return cleanWhole==="0" && !cleanFraction ? null : cleanWhole + (cleanFraction ? "." + cleanFraction : "");
    }
    case "windingShape": return /^[VW](?:[ -]SHAPED)?$/.test(v) ? v[0] : null;
    case "windingMaterial": {
      const grade=v.match(/^(?:(?:SS|STAINLESS STEEL)\s*)?(304L?|316L?|321|347)(?:\s*(?:SS|STAINLESS STEEL))?$/)?.[1];
      return grade ?? null;
    }
    case "filler": return /^(?:FLEXIBLE GRAPHITE|PTFE)$/.test(v) ? v : null;
    case "inner": return /^(?:IR|SG|NONE)$/.test(v) ? v : null;
    case "outer": return /^(?:SG\/IR|IR|SG|NONE)$/.test(v) ? v : null;
    case "standard": return /^ASME B16\.\d{1,2}$/.test(v) ? v : null;
  }
}

export function compareVerifiedGasketSku(required: GasketRequirementsForQualification, skuRecordKey: string, facts: GasketFacts): GasketVerdict {
  if (!skuRecordKey) return unavailable();
  const wanted = requestedValues(required);
  const missing: GasketField[] = [], conflicts: GasketField[] = [];
  for (const name of fields) {
    const target = canonical(name, wanted[name]);
    const fact = facts[name];
    const actual = fact?.state === "EXACT" && fact.skuRecordKey === skuRecordKey ? canonical(name,fact.value) : null;
    if (!target || !actual) missing.push(name);
    else if (actual !== target) conflicts.push(name);
  }
  return { kind: conflicts.length ? "MISMATCH" : missing.length ? "LEAD" : "EXACT", missing, conflicts };
}

const officialLabels: Record<string, GasketField> = {
  "SERIES": "series", "NPS": "nps", "DN": "dn", "PRESSURE CLASS": "flangeClass", "FACING": "facing",
  "RING ID (IN)": "id", "RING OD (IN)": "od", "THICKNESS (IN)": "thickness", "WINDING STRIP SHAPE": "windingShape",
  "WINDING STRIP MATERIAL": "windingMaterial", "FILLER": "filler", "INNER RING DESIGNATION": "inner",
  "OUTER CENTERING RING DESIGNATION": "outer", "STANDARD": "standard",
};

/** Only a closed, one-SKU official product observation can supply facts. Each
 * value must occupy its own labelled cell on that SKU record, never come from
 * concatenated adjacent catalogue rows or an extracted search snippet. An
 * unfamiliar layout or substitution stays a lead; this is not a web publisher. */
function readOfficialSku(text: unknown, sku: string): GasketFacts | null {
  if (typeof text !== "string" || text.length > 2400 ||
      !/^[A-Z0-9][A-Z0-9./_-]{1,64}$/i.test(sku)) return null;
  const [heading, ...lines] = text.trim().replace(/\r\n/g,"\n").split("\n").map(v=>v.trim()).filter(Boolean);
  if (heading?.match(/^SKU\s*:\s*(\S+)$/i)?.[1] !== sku || lines.length > fields.length) return null;
  const found: GasketFacts = {};
  for (const line of lines) {
    const match=line.match(/^([A-Z ()]+)\s*:\s*(.{1,80})$/i);
    const k=match ? officialLabels[match[1].trim().toUpperCase()] : undefined;
    if (!k || Object.hasOwn(found,k)) return null;
    const value=match![2].trim();
    found[k]=canonical(k,value) ? {state:"EXACT",skuRecordKey:sku,value} : {state:"AMBIGUOUS"};
  }
  return found;
}

type Scope = { organizationId:string; enquiryId:string; enquiryItemId:string; supplierId:string; recipient:string };
type Evidence = {
  id:string; organizationId:string; enquiryId:string; enquiryItemId:string;
  supplierId:string|null; qualified:boolean; source:string; evidenceJson:string;
};
type CurrentSupplier = {
  id:string; organizationId:string; website?:string|null; domain?:string|null;
  email?:string|null; contacts: readonly {email:unknown}[];
};
type ContactProof = NonNullable<Parameters<typeof hasOfficialOutreachContact>[0]["contact"]>;
const digest = /^[a-f0-9]{64}$/;

type PublishedProof = {
  version:2; rowBindingSha256:string; specificationSha256:string; skuRecordKey:string;
  recipient:string; captureSha256:string; pressureMaxAsWritten:string|null;
};

function pressureMax(value: unknown): {psi:string; approximate:boolean}|null {
  if (typeof value !== "string") return null;
  const m=value.trim().match(/^(~?)([1-9](?:\d{0,8}|\d{0,2}(?:,\d{3}){1,2}))\s*psi\s+max$/i);
  return m ? {psi:m[2].replace(/,/g,""),approximate:m[1]==="~"} : null;
}

function matchesStatedMaximum(wanted: unknown, offered: unknown): boolean {
  if (wanted===null || wanted===undefined) return true;
  const target=pressureMax(wanted), actual=pressureMax(offered);
  return Boolean(target&&actual&&target.psi===actual.psi&&(target.approximate||!actual.approximate));
}

/** Separate namespace: normal daily generic evidence never owns this identity.
 * The ID binds captured raw bytes separately from the closed selected SKU cells. */
export function gasketPublishedEvidenceId(input: {
  scope:Scope; observation:NonNullable<ReturnType<typeof exactOfficialObservation>>;
  capabilityText:string; observedProductAt:string; proof:PublishedProof;
}): string {
  const {scope,observation,capabilityText,observedProductAt,proof}=input;
  return "gasketsku_"+createHash("sha256").update(JSON.stringify([
    "gasket-catalog-v2",scope.organizationId,scope.enquiryId,scope.enquiryItemId,scope.supplierId,
    observation.email,observation.productPage,observation.contactPage,observation.checkedAt.toISOString(),
    observedProductAt,proof.rowBindingSha256,proof.specificationSha256,proof.skuRecordKey,
    proof.captureSha256,proof.pressureMaxAsWritten,capabilityText,
  ])).digest("hex");
}

function readPublishedProof(proof: Record<string, unknown>): PublishedProof|null {
  return proof.version===2 && typeof proof.rowBindingSha256==="string" && typeof proof.specificationSha256==="string" &&
    typeof proof.skuRecordKey==="string" && typeof proof.recipient==="string" &&
    typeof proof.captureSha256==="string" && digest.test(proof.captureSha256) &&
    (proof.pressureMaxAsWritten===null || (typeof proof.pressureMaxAsWritten==="string" && pressureMax(proof.pressureMaxAsWritten)))
    ? {version:2,rowBindingSha256:proof.rowBindingSha256,specificationSha256:proof.specificationSha256,
      skuRecordKey:proof.skuRecordKey,recipient:proof.recipient,captureSha256:proof.captureSha256,
      pressureMaxAsWritten:proof.pressureMaxAsWritten as string|null} : null;
}

/** Recheck already-loaded authoritative evidence. No permissions, provider
 * activity, price, stock, or dispatch are implied by EXACT. Do not populate
 * gasketSkuV1 from a generic lead or a model's guess. */
export function verifyGasketCandidateEvidence(input: {
  binding: GasketQualificationBinding; scope: Scope; evidence: Evidence; supplier: CurrentSupplier; now: Date; requirePublishedEvidence?:true;
}): (GasketVerdict & {kind:"EXACT"; evidenceFingerprintSha256:string}) | (GasketVerdict & {kind:"LEAD"|"MISMATCH"}) {
  const {binding, scope, evidence, supplier, now}=input;
  const recipient=normalizeOutreachEmail(scope.recipient);
  if (!recipient || !scope.organizationId || !scope.enquiryId || !scope.enquiryItemId || !scope.supplierId ||
      evidence.organizationId!==scope.organizationId || evidence.enquiryId!==scope.enquiryId || evidence.enquiryItemId!==scope.enquiryItemId ||
      evidence.supplierId!==scope.supplierId || evidence.qualified!==true || evidence.source!=="SEARCH" ||
      supplier.id!==scope.supplierId || supplier.organizationId!==scope.organizationId ||
      supplierOutreachAddress(supplier.email,supplier.contacts)!==recipient ||
      !digest.test(binding.rowBindingSha256) || !digest.test(binding.specificationSha256)) return unavailable();
  const data=record(parseJson<unknown>(evidence.evidenceJson,null));
  const proof=record(data?.gasketSkuV1);
  if (!data || data.observedProductPage!==true || !proof || (proof.version!==1 && proof.version!==2) ||
      proof.rowBindingSha256!==binding.rowBindingSha256 || proof.specificationSha256!==binding.specificationSha256 ||
      proof.recipient!==recipient || typeof proof.skuRecordKey!=="string") return unavailable();
  const contact=record(data.contactProvenance) as ContactProof | null;
  if (!hasOfficialOutreachContact({supplierWebsite:supplier.website,supplierDomain:supplier.domain,
      email:recipient,capabilityUrl:data.sourceUrl,contact})) return unavailable();
  const observation=exactOfficialObservation({sourceUrl:data.sourceUrl,observedProductAt:data.observedProductAt,
    capabilityText:data.capabilityText,email:recipient,contact},now);
  if (!observation) return unavailable();
  const published=readPublishedProof(proof);
  if ((proof.version===2 || input.requirePublishedEvidence) && !published) return unavailable();
  if (!matchesStatedMaximum(binding.requirements.product.pressureMaxAsWritten,published?.pressureMaxAsWritten)) return unavailable();
  const id=published && typeof data.capabilityText==="string" && typeof data.observedProductAt==="string"
    ? gasketPublishedEvidenceId({scope,observation,capabilityText:data.capabilityText,observedProductAt:data.observedProductAt,proof:published})
    : officialObservationEvidenceId({enquiryId:scope.enquiryId,enquiryItemId:scope.enquiryItemId,supplierId:scope.supplierId,observation});
  if (evidence.id!==id) return unavailable();
  const facts=readOfficialSku(data.capabilityText,proof.skuRecordKey);
  if (!facts) return unavailable();
  const verdict=compareVerifiedGasketSku(binding.requirements,proof.skuRecordKey,facts);
  if (verdict.kind !== "EXACT") return {...verdict,kind:verdict.kind};
  // The existing daily evidence ID does not encode content. Freeze both.
  const evidenceFingerprintSha256=createHash("sha256").update(JSON.stringify([
    published ? "gasket-sku-v2" : "gasket-sku-v1", evidence.id, scope.organizationId, scope.enquiryId, scope.enquiryItemId,
    scope.supplierId, recipient, binding.rowBindingSha256, binding.specificationSha256,
    proof.skuRecordKey, data.capabilityText, data.observedProductAt, observation.productPage,
    observation.contactPage, observation.checkedAt.toISOString(),
  ])).digest("hex");
  return {...verdict,kind:"EXACT",evidenceFingerprintSha256};
}
