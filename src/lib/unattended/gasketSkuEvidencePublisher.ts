import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { extractGasketCatalogRecords } from "../sourcing/gasketCatalogRecords";
import { isSafePublicUrl, type PublicResource } from "../sourcing/pages";
import { exactOfficialObservation, isCurrentWebEvidenceTime } from "./officialEvidenceFreshness";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress, verifiedPageKey } from "./outreachShortlist";
import {
  gasketPublishedEvidenceId, verifyGasketCandidateEvidence,
  type GasketQualificationBinding,
} from "./requisitionGasketQualification";

type QualificationInput = Parameters<typeof verifyGasketCandidateEvidence>[0];
type ContactProof = NonNullable<Parameters<typeof hasOfficialOutreachContact>[0]["contact"]>;
export type GasketSkuObservation = {
  kind: "FIRST_PARTY_PUBLIC_RESOURCE";
  requestedUrl: string;
  retrievedAt: string;
  resource: Extract<PublicResource, {ok:true}>;
  contactProvenance: ContactProof;
};
type ActiveSupplier = QualificationInput["supplier"] & {
  name: string; status: string; doNotContact: boolean; bouncedAt: Date | null; isDemo: boolean;
};
type EvidenceRow = QualificationInput["evidence"] & {
  supplierId: string; supplierName: string; qualified: true; source: "SEARCH"; reason: string; score: number; createdAt: Date;
};
export type PreparedGasketSkuEvidence = Readonly<{evidence: Readonly<EvidenceRow>; evidenceFingerprintSha256:string}>;
const preparedFromCollector = new WeakMap<PreparedGasketSkuEvidence,EvidenceRow>();
const marketplace = /(?:^|\.)(?:alibaba|1688|indiamart|made-in-china|tradeindia|thomasnet|europages|globalsources|exportersindia|ec21|tradekey|go4worldbusiness|yellowpages|amazon|ebay|facebook|instagram|youtube|linkedin|github)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;
const utf8 = new TextDecoder("utf-8", { fatal:true });

function officialHttps(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 768 || !isSafePublicUrl(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" && !url.port && !url.hash && !marketplace.test(url.hostname) ? url : null;
}

/** Store only the exact address and page observations used by the proof. Do not
 * retain the full public page or public address/phone lists on the enquiry. */
function minimalRecipientProof(contact: ContactProof, address: string): ContactProof | null {
  const officialContactUrl = officialHttps(contact.officialContactUrl);
  if (!officialContactUrl || !Array.isArray(contact.pages) || contact.pages.length > 12 ||
      contact.hasPublicEmail !== true || contact.contactCheckStatus !== "CHECKED" ||
      contact.verificationStatus !== "VERIFIED_PUBLIC_EMAIL" ||
      normalizeOutreachEmail(contact.verifiedEmail) !== address) return null;
  const expected = verifiedPageKey(officialContactUrl.href);
  const pages = contact.pages.flatMap((page) =>
    page?.status === "PUBLIC_PAGE" && Array.isArray(page.emails) &&
    page.emails.some((email: unknown) => normalizeOutreachEmail(email) === address) &&
    officialHttps(page.sourceUrl) && verifiedPageKey(page.sourceUrl) === expected &&
    typeof page.retrievedAt === "string"
      ? [{status:"PUBLIC_PAGE",sourceUrl:officialContactUrl.href,emails:[address],retrievedAt:page.retrievedAt}]
      : []);
  if (!pages.length || new Set(pages.map(page => page.retrievedAt)).size !== 1) return null;
  return {hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",
    officialContactUrl:officialContactUrl.href,verifiedEmail:address,pages:pages.slice(0,1)};
}

/** Trusted server collector only. Never construct the observation from inbox,
 * form, model, URL hints or cached snippets. This function has no fetch path
 * and does not constitute permission to discover, contact, send or unpause. */
export function prepareGasketSkuEvidence(input: {
  binding: GasketQualificationBinding; scope: QualificationInput["scope"]; supplier: ActiveSupplier;
  observation: GasketSkuObservation; now: Date;
}): PreparedGasketSkuEvidence | null {
  const {binding,scope,supplier,observation,now}=input;
  if (supplier.organizationId!==scope.organizationId || supplier.id!==scope.supplierId ||
      supplier.status!=="ACTIVE" || supplier.doNotContact!==false || supplier.bouncedAt!==null || supplier.isDemo!==false ||
      typeof supplier.name!=="string" || !supplier.name.trim() || supplier.name.length>240 ||
      observation.kind!=="FIRST_PARTY_PUBLIC_RESOURCE") return null;
  const { resource }=observation;
  const recipient=normalizeOutreachEmail(scope.recipient);
  const requested=officialHttps(observation.requestedUrl), final=officialHttps(resource?.finalUrl);
  const pageKey=verifiedPageKey(final?.href);
  if (!recipient || supplierOutreachAddress(supplier.email,supplier.contacts)!==recipient || !requested || !final ||
      !pageKey || pageKey!==verifiedPageKey(requested.href) || final.pathname==="/" ||
      resource.ok!==true || resource.status!=="OK" || resource.truncated!==false || !Buffer.isBuffer(resource.body) ||
      resource.body.length<32 || resource.body.length>400_000 ||
      !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(resource.contentType) ||
      !isCurrentWebEvidenceTime(new Date(observation.retrievedAt),now)) return null;
  const contact=minimalRecipientProof(observation.contactProvenance,recipient);
  if (!contact || !hasOfficialOutreachContact({supplierWebsite:supplier.website,supplierDomain:supplier.domain,
    email:recipient,capabilityUrl:final.href,contact})) return null;
  let html: string;
  try { html=utf8.decode(resource.body) } catch { return null }
  const records=extractGasketCatalogRecords(html,final.href);
  if (!records.length || records.length>64) return null;
  const captureSha256=createHash("sha256").update(resource.body).digest("hex");
  const winners: PreparedGasketSkuEvidence[]=[];
  for (const record of records) {
    const data={
      observedProductPage:true,sourceUrl:final.href,observedProductAt:observation.retrievedAt,
      capabilityText:record.capabilityText,contactProvenance:contact,
      gasketSkuV1:{version:2 as const,rowBindingSha256:binding.rowBindingSha256,specificationSha256:binding.specificationSha256,
        skuRecordKey:record.skuRecordKey,recipient,captureSha256,pressureMaxAsWritten:record.pressureMaxAsWritten??null},
    };
    const exact=exactOfficialObservation({sourceUrl:data.sourceUrl,observedProductAt:data.observedProductAt,
      capabilityText:data.capabilityText,email:recipient,contact},now);
    if (!exact) continue;
    const id=gasketPublishedEvidenceId({
      scope,observation:exact,capabilityText:data.capabilityText,observedProductAt:data.observedProductAt,proof:data.gasketSkuV1,
    });
    const evidence:EvidenceRow={
      id,organizationId:scope.organizationId,enquiryId:scope.enquiryId,enquiryItemId:scope.enquiryItemId,
      supplierId:scope.supplierId,supplierName:supplier.name,source:"SEARCH",qualified:true,
      reason:"One current official SKU matches this gasket's technical requirements.",score:1,
      evidenceJson:JSON.stringify(data),createdAt:exact.checkedAt,
    };
    const verdict=verifyGasketCandidateEvidence({binding,scope,supplier,evidence,now,requirePublishedEvidence:true});
    if (verdict.kind==="EXACT") winners.push(Object.freeze({evidence:Object.freeze({...evidence,createdAt:new Date(evidence.createdAt)}),
      evidenceFingerprintSha256:verdict.evidenceFingerprintSha256}));
  }
  // A page with two different plausible SKU matches is not a uniquely proven
  // record. Do not rank, merge or choose the first of those products.
  if (winners.length!==1) return null;
  const selected=winners[0];
  preparedFromCollector.set(selected,{...selected.evidence,createdAt:new Date(selected.evidence.createdAt)});
  return selected;
}

/** Use only inside the caller's authorized tenant transaction, after re-reading
 * exact source binding, active supplier/recipient, and policy under its locks.
 * Never updates a previous evidence row (including a colliding or altered row). */
export async function publishPreparedGasketSkuEvidence(
  client: Pick<Prisma.TransactionClient,"sourcingCandidateEvidence">,
  prepared: PreparedGasketSkuEvidence,
  now = new Date(),
): Promise<{id:string;evidenceFingerprintSha256:string}|null> {
  const row=preparedFromCollector.get(prepared);
  if (!row || !isCurrentWebEvidenceTime(row.createdAt,now)) return null;
  await client.sourcingCandidateEvidence.createMany({data:[row],skipDuplicates:true});
  const actual=await client.sourcingCandidateEvidence.findFirst({
    where:{id:row.id,organizationId:row.organizationId,enquiryId:row.enquiryId,enquiryItemId:row.enquiryItemId,
      supplierId:row.supplierId},
    select:{id:true,source:true,qualified:true,evidenceJson:true,createdAt:true},
  });
  if (!actual || actual.source!==row.source || actual.qualified!==true || actual.evidenceJson!==row.evidenceJson ||
      actual.createdAt.getTime()!==row.createdAt.getTime()) return null;
  return {id:actual.id,evidenceFingerprintSha256:prepared.evidenceFingerprintSha256};
}
