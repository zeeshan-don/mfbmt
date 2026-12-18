/**
 * Unified public contact contract.
 *
 * The production contact extractor returns { emails, phones, contactLinks }.
 * Older discovery code expected an array of { email } objects. Both shapes are
 * accepted here and validated so no caller can silently lose a real contact or
 * invent one.
 */
export type NormalizedPublicContacts = {
  emails: string[];
  phones: string[];
  contactLinks: string[];
  sourceUrl: string | null;
  retrievedAt: string | null;
  provenance: string;
};

export type ContactMethodStatus =
  | "VERIFIED_EMAIL"
  | "PUBLISHED_BUSINESS_WHATSAPP"
  | "CONTACT_FORM_ONLY"
  | "PRICE_ON_REQUEST"
  | "CONTACT_UNAVAILABLE"
  | "INACCESSIBLE_WEBSITE"
  | "CONTACT_BLOCKED_OR_EXCLUDED";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const SALES_PRIORITY = [
  /^sales(?:\.|@|\+|_|-)/i,
  /^quot(?:e|ation)s?/i,
  /^rfq/i,
  /^procurement/i,
  /^tender/i,
  /^enquir(?:y|ies)/i,
  /^export/i,
  /^info/i,
  /^contact/i,
  /^office/i,
];

export function validPublicEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase().replace(/^mailto:/, "").split("?")[0];
  if (!EMAIL_RE.test(email)) return null;
  if (/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(email)) return null;
  if (/(example\.com|sentry\.io|wixpress\.com|wordpress\.com)/i.test(email)) return null;
  return email;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry ?? "").trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[,;\s]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Accepts either the production object shape or the legacy array of contacts.
 * Never derives or guesses an address.
 */
export function normalizePublicContacts(raw: unknown): NormalizedPublicContacts {
  const emails: string[] = [];
  const phones: string[] = [];
  const contactLinks: string[] = [];
  let sourceUrl: string | null = null;
  let retrievedAt: string | null = null;
  let provenance = "PUBLIC_PAGE";

  const pushEmail = (value: unknown) => {
    const email = validPublicEmail(value);
    if (email && !emails.includes(email)) emails.push(email);
  };
  const pushPhone = (value: unknown) => {
    if (typeof value === "string" && value.trim()) {
      const phone = value.trim();
      if (!phones.includes(phone)) phones.push(phone);
    }
  };
  const pushLink = (value: unknown) => {
    if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
      const link = value.trim();
      if (!contactLinks.includes(link)) contactLinks.push(link);
    }
  };

  if (Array.isArray(raw)) {
    provenance = "LEGACY_CONTACT_ARRAY";
    for (const entry of raw) {
      if (typeof entry === "string") {
        pushEmail(entry);
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      pushEmail(record.email);
      pushEmail(record.mail);
      pushPhone(record.phone);
      pushPhone(record.whatsapp);
      for (const link of stringList(record.contactLinks)) pushLink(link);
      if (typeof record.sourceUrl === "string") sourceUrl = sourceUrl ?? record.sourceUrl;
      if (typeof record.retrievedAt === "string") retrievedAt = retrievedAt ?? record.retrievedAt;
    }
  } else if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const email of stringList(record.emails)) pushEmail(email);
    pushEmail(record.email);
    for (const phone of stringList(record.phones)) pushPhone(phone);
    pushPhone(record.phone);
    pushPhone(record.whatsapp);
    for (const link of stringList(record.contactLinks)) pushLink(link);
    if (typeof record.sourceUrl === "string") sourceUrl = record.sourceUrl;
    if (record.retrievedAt instanceof Date) retrievedAt = record.retrievedAt.toISOString();
    else if (typeof record.retrievedAt === "string") retrievedAt = record.retrievedAt;
    if (typeof record.provenance === "string") provenance = record.provenance;
  }

  return { emails, phones, contactLinks, sourceUrl, retrievedAt, provenance };
}

/** Prefer a verified sales/quotation address over generic addresses. */
export function preferredContactEmail(contacts: NormalizedPublicContacts): string | null {
  if (contacts.emails.length === 0) return null;
  for (const pattern of SALES_PRIORITY) {
    const match = contacts.emails.find((email) => pattern.test(email));
    if (match) return match;
  }
  return contacts.emails[0];
}

export function classifyContactMethod(input: {
  contacts: NormalizedPublicContacts;
  priceOnRequest?: boolean;
  hasContactForm?: boolean;
  siteStatus?: "OK" | "INACCESSIBLE" | "BLOCKED" | "ROBOTS";
  excluded?: boolean;
}): { status: ContactMethodStatus; email: string | null; reason: string } {
  if (input.excluded) {
    return { status: "CONTACT_BLOCKED_OR_EXCLUDED", email: null, reason: "Contact is suppressed, opted out or bounced." };
  }
  const email = preferredContactEmail(input.contacts);
  if (email) {
    return {
      status: "VERIFIED_EMAIL",
      email,
      reason: input.priceOnRequest ? "Public business email found; pricing is available on request." : "Public business email found on a public page.",
    };
  }
  if (input.siteStatus === "BLOCKED" || input.siteStatus === "ROBOTS") {
    return { status: "CONTACT_BLOCKED_OR_EXCLUDED", email: null, reason: "Website blocks automated contact retrieval." };
  }
  if (input.siteStatus === "INACCESSIBLE") {
    return { status: "INACCESSIBLE_WEBSITE", email: null, reason: "Website could not be read safely." };
  }
  if (input.contacts.phones.length > 0) {
    return {
      status: "PUBLISHED_BUSINESS_WHATSAPP",
      email: null,
      reason: "Only a published business phone or WhatsApp number is available; email contact is not verified.",
    };
  }
  if (input.hasContactForm || input.contacts.contactLinks.length > 0) {
    return { status: "CONTACT_FORM_ONLY", email: null, reason: "Only a public contact form is available." };
  }
  if (input.priceOnRequest) {
    return { status: "PRICE_ON_REQUEST", email: null, reason: "Supplier publishes price-on-request pages but no verifiable email." };
  }
  return { status: "CONTACT_UNAVAILABLE", email: null, reason: "No public contact method was found." };
}
