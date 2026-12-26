import { db } from "../db";
import { stringifyJson } from "../json";
import type { SourcingCandidate } from "../sourcing/types";
import { normalizeDomain, normalizeSupplierEmail, normalizeSupplierEmails } from "../sourcing/contacts";
import { directoryHostOf } from "../sourcing/classification";
import { writeAudit } from "../audit";

function websiteOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

type EvidenceContacts = {
  emails?: string[];
  phones?: string[];
  contactLinks?: string[];
  sourceUrl?: string;
  emailSourceUrls?: Record<string, string>;
};

function contactsFromEvidence(candidate: SourcingCandidate): EvidenceContacts {
  const raw = candidate.evidence?.publicContacts;
  if (!raw || typeof raw !== "object") return {};
  const record = raw as Record<string, unknown>;
  const emailSourceUrls = new Map<string, string>();
  if (record.emailSourceUrls && typeof record.emailSourceUrls === "object") {
    for (const [rawEmail, url] of Object.entries(record.emailSourceUrls)) {
      const email = normalizeSupplierEmail(rawEmail);
      if (email && !emailSourceUrls.has(email) && typeof url === "string" &&
          /^https?:\/\//i.test(url) && normalizeDomain(url) === normalizeDomain(candidate.sourceUrl)) {
        emailSourceUrls.set(email, url);
      }
    }
  }
  return {
    emails: Array.isArray(record.emails) ? normalizeSupplierEmails(record.emails) : [],
    phones: Array.isArray(record.phones) ? record.phones.filter((value): value is string => typeof value === "string") : [],
    contactLinks: Array.isArray(record.contactLinks)
      ? record.contactLinks.filter((value): value is string => typeof value === "string")
      : [],
    sourceUrl: typeof record.sourceUrl === "string" ? record.sourceUrl : candidate.sourceUrl ?? undefined,
    emailSourceUrls: Object.fromEntries(emailSourceUrls),
  };
}

/**
 * Upserts only what the public page actually showed. A discovered supplier is
 * never promoted to VERIFIED and its contact is never guessed.
 */
export async function upsertProspectFromCandidate(
  candidate: SourcingCandidate,
  category: string | null,
): Promise<{ supplierId: string; created: boolean } | null> {
  if (!candidate.sourceUrl) return null;
  const domain = normalizeDomain(candidate.sourceUrl);
  if (!domain || (candidate.adapter === "PUBLIC_WEB" && directoryHostOf(candidate.sourceUrl))) return null;

  const existing = await db.supplier.findFirst({
    where: { domain },
    select: { id: true, email: true, phone: true, identityStatus: true, lastVerifiedAt: true },
  });
  const publicContacts = contactsFromEvidence(candidate);
  if (existing) {
    if (publicContacts.emails?.length || publicContacts.phones?.length) {
      // A scraped address must never inherit existing verification. Fill only
      // a blank, unverified slot, using a write-time predicate to handle a
      // concurrent verification or contact edit. Alternatives stay non-primary.
      const unverified = { id: existing.id, identityStatus: { notIn: ["VERIFIED", "CONTACT_CONFIRMED"] }, lastVerifiedAt: null };
      const mayFillBlank = !existing.lastVerifiedAt && !["VERIFIED", "CONTACT_CONFIRMED"].includes(existing.identityStatus);
      if (mayFillBlank && !existing.email && publicContacts.emails?.[0]) await db.supplier.updateMany({
        where: { ...unverified, email: null },
        data: { email: publicContacts.emails[0] },
      });
      if (mayFillBlank && !existing.phone && publicContacts.phones?.[0]) await db.supplier.updateMany({
        where: { ...unverified, phone: null },
        data: { phone: publicContacts.phones[0] },
      });
      await addContacts(existing.id, candidate, publicContacts);
    }
    return { supplierId: existing.id, created: false };
  }

  const supplier = await db.supplier.create({
    data: {
      name: candidate.supplierName.trim().slice(0, 200) || domain,
      website: websiteOrigin(candidate.sourceUrl),
      domain,
      country: null,
      categories: stringifyJson(category ? [category] : []),
      status: "UNVERIFIED",
      identityStatus: "DOMAIN_OBSERVED",
      notes: "Discovered from a public supplier result. Confirm the company and contact before relying on it.",
      discoveredFromUrl: candidate.sourceUrl,
      discoveredAt: candidate.retrievedAt,
      email: publicContacts.emails?.[0] ?? null,
      phone: publicContacts.phones?.[0] ?? null,
    },
  });
  await addContacts(supplier.id, candidate, publicContacts);
  await writeAudit({
    action: "supplier.prospect_discovered",
    entityType: "Supplier",
    entityId: supplier.id,
    actorLabel: "sourcing",
    meta: {
      name: supplier.name,
      domain,
      sourceUrl: candidate.sourceUrl,
      emails: publicContacts.emails?.length ?? 0,
      phones: publicContacts.phones?.length ?? 0,
    },
  });
  return { supplierId: supplier.id, created: true };
}

async function addContacts(supplierId: string, candidate: SourcingCandidate, contacts: EvidenceContacts): Promise<void> {
  const sourceUrl = contacts.sourceUrl ?? candidate.sourceUrl ?? null;
  const retrievedAt = candidate.retrievedAt;
  if (contacts.emails?.length) {
    for (const email of contacts.emails.slice(0, 3)) {
      const exists = await db.supplierContact.findFirst({ where: { supplierId, email } });
      if (!exists) {
        await db.supplierContact.create({
          data: {
            supplierId,
            name: "Public contact",
            email,
            sourceUrl: contacts.emailSourceUrls?.[email] ?? sourceUrl,
            retrievedAt,
            isPrimary: false,
          },
        });
      }
    }
  }
  if (contacts.phones?.length) {
    for (const phone of contacts.phones.slice(0, 3)) {
      const exists = await db.supplierContact.findFirst({ where: { supplierId, phone } });
      if (!exists) {
        await db.supplierContact.create({
          data: { supplierId, name: "Public phone", phone, sourceUrl, retrievedAt },
        });
      }
    }
  }
}
