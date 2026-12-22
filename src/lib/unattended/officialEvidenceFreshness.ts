import { createHash } from "node:crypto";
import { hasOfficialOutreachContact, normalizeOutreachEmail, verifiedPageKey } from "./outreachShortlist";

export const VERIFIED_WEB_EVIDENCE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

type ContactProof = NonNullable<Parameters<typeof hasOfficialOutreachContact>[0]["contact"]>;
type OfficialObservation = {
  email: string;
  productPage: string;
  contactPage: string;
  checkedAt: Date;
};

export function isCurrentWebEvidenceTime(time: Date | null | undefined, now: Date) {
  const age = time instanceof Date ? now.getTime() - time.getTime() : NaN;
  return age >= 0 && age < VERIFIED_WEB_EVIDENCE_MAX_AGE_MS;
}

/** The older of the two actual page observations controls expiry. A provider
 * hit date or a cache-read/parse date is not an observation. */
export function exactOfficialObservation(input: {
  sourceUrl: unknown;
  observedProductAt: unknown;
  capabilityText: unknown;
  email: unknown;
  contact: ContactProof | null | undefined;
}, now: Date): OfficialObservation | null {
  const email = normalizeOutreachEmail(input.email);
  const productPage = verifiedPageKey(input.sourceUrl);
  const contactPage = verifiedPageKey(input.contact?.officialContactUrl);
  if (!email || !productPage || !contactPage ||
      typeof input.capabilityText !== "string" || !input.capabilityText.trim() ||
      typeof input.observedProductAt !== "string" ||
      !hasOfficialOutreachContact({ supplierWebsite: input.sourceUrl, supplierDomain: null,
        email, capabilityUrl: input.sourceUrl, contact: input.contact })) return null;
  const productAt = new Date(input.observedProductAt);
  if (!isCurrentWebEvidenceTime(productAt, now)) return null;
  const observations = (Array.isArray(input.contact?.pages) ? input.contact.pages : []).flatMap((page) => {
    if (page?.status !== "PUBLIC_PAGE" || verifiedPageKey(page.sourceUrl) !== contactPage ||
        !Array.isArray(page.emails) || !page.emails.some((entry: unknown) => normalizeOutreachEmail(entry) === email) ||
        typeof page.retrievedAt !== "string") return [];
    const at = new Date(page.retrievedAt);
    return isCurrentWebEvidenceTime(at, now) ? [at.getTime()] : [];
  });
  if (!observations.length) return null;
  return { email, productPage, contactPage, checkedAt: new Date(Math.min(productAt.getTime(), Math.max(...observations))) };
}

/** One immutable proof per exact supplier/item/product/page/address and observation
 * day. Concurrent job retries share the same primary key; reusing raw cached pages
 * can only contribute their original dated observation, never renew its age. */
export function officialObservationEvidenceId(input: {
  enquiryId: string; enquiryItemId: string; supplierId: string; observation: OfficialObservation;
}) {
  const proof = input.observation;
  return "webproof_" + createHash("sha256").update(JSON.stringify([
    input.enquiryId, input.enquiryItemId, input.supplierId, proof.productPage, proof.contactPage, proof.email,
    Math.floor(proof.checkedAt.getTime() / DEDUPE_WINDOW_MS),
  ])).digest("hex");
}
