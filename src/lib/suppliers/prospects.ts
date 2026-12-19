import { db } from "../db";
import { stringifyJson } from "../json";
import type { SourcingCandidate } from "../sourcing/types";
import { normalizeDomain, normalizeSupplierEmail, normalizeSupplierEmails } from "../sourcing/contacts";
import { directoryHostOf } from "../sourcing/classification";
import { writeAudit } from "../audit";
import { createDraftSupplierQuoteRequest, sendSupplierQuoteRequest } from "../workflow/supplierQuotes";
import { getOrgLimits } from "../limits";
import { stringifyJson as json } from "../json";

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

/**
 * Creates a prospect record for each newly discovered public supplier and, only
 * when there is no public price and a real contact, queues one draft RFQ.
 * Auto-send requires a separate standing policy, an independently verified
 * listing and an already verified, active supplier with email.
 */
export async function upsertProspectsAndDraftRfqs(
  item: { id: string; category: string | null; description: string },
  candidates: SourcingCandidate[],
  options?: { verifiedListings?: ReadonlySet<SourcingCandidate> },
): Promise<{ prospects: number; drafts: number }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    // Grouped unattended sourcing owns all RFQ drafts and sends. Per-item
    // prospect RFQ auto-sending is disabled while a sourcing policy exists.
    return { prospects: 0, drafts: 0 };
  }
  let prospects = 0;
  let drafts = 0;
  // Multi-supplier RFQ preparation is an owner control, not a hidden constant:
  // a serious tender may need several suppliers approached, while the approval
  // gate and contact checks still apply to every draft.
  const limits = await getOrgLimits();
  const draftLimit = Math.max(0, Math.min(20, limits.maxDraftRfqsPerItem));
  // Contact-enriched candidates should not sit behind raw listing duplicates.
  const sorted = [...candidates].sort((a, b) =>
    Number(Boolean(contactsFromEvidence(b).emails?.length)) - Number(Boolean(contactsFromEvidence(a).emails?.length)));
  const seenDomains = new Set<string>();
  for (const candidate of sorted.filter((candidate) => {
    const domain = normalizeDomain(candidate.sourceUrl);
    if (!domain || (candidate.adapter === "PUBLIC_WEB" && directoryHostOf(candidate.sourceUrl)) || seenDomains.has(domain)) return false;
    seenDomains.add(domain);
    return true;
  }).slice(0, 20)) {
    try {
      const result = await upsertProspectFromCandidate(candidate, item.category);
      if (!result) continue;
      if (result.created) prospects += 1;
      // When an AI comparison is available, only draft RFQs for candidates it
      // recommended. This keeps unverified scraped contacts out of the draft
      // queue unless the evidence actually supports the requested spec. When
      // no comparison ran, behaviour is unchanged.
      const aiAssessment = candidate.evidence?.aiComparison as { recommended?: boolean } | undefined;
      if (aiAssessment && aiAssessment.recommended === false) continue;
      if (candidate.unitPrice != null || drafts >= draftLimit) continue;
      const supplier = await db.supplier.findUnique({
        where: { id: result.supplierId },
        select: { id: true, email: true, phone: true, whatsapp: true, doNotContact: true, status: true, identityStatus: true },
      });
      if (!supplier || supplier.doNotContact || supplier.status === "BLOCKED") continue;
      if (!supplier.email && !supplier.phone && !supplier.whatsapp) continue;
      const existing = await db.supplierQuote.findFirst({
        where: { supplierId: supplier.id, enquiryItemId: item.id, status: { not: "EXPIRED" } },
        select: { id: true },
      });
      if (existing) continue;
      const draft = await createDraftSupplierQuoteRequest({
        supplierId: supplier.id,
        enquiryItemId: item.id,
        userId: "system",
        actorLabel: "sourcing",
      });
      if (draft.ok) {
        drafts += 1;
        if (options?.verifiedListings?.has(candidate) && limits.supplierAutoSendVerified &&
            supplier.email && supplier.status === "ACTIVE" && supplier.identityStatus === "VERIFIED") {
          const owner = await db.user.findFirst({ where: { role: "OWNER", isActive: true }, select: { id: true, name: true } });
          if (owner) {
            const approval = await db.approval.create({
              data: {
                type: "SUPPLIER_QUOTE_SEND",
                entityType: "SupplierQuote",
                entityId: draft.quoteId,
                status: "APPROVED",
                requestedBy: "standing auto-send policy",
                decidedById: owner.id,
                decidedAt: new Date(),
                reason: "Owner enabled auto-send to verified suppliers; recorded standing approval.",
                payloadJson: json({ supplier: supplier.id, policy: "supplierAutoSendVerified" }),
              },
            });
            const sent = await sendSupplierQuoteRequest(draft.quoteId);
            await writeAudit({
              action: sent.disposition === "DELEGATED" ? "supplier_quote.auto_send_delegated" :
                sent.ok ? "supplier_quote.auto_sent_verified" : "supplier_quote.auto_send_blocked",
              entityType: "SupplierQuote",
              entityId: draft.quoteId,
              actorLabel: "auto-send-policy",
              meta: { approvalId: approval.id, detail: sent.detail },
            });
          }
        }
      }
    } catch (error) {
      // Discovery is additive: one bad page must not fail a sourcing run.
      await writeAudit({
        action: "supplier.prospect_failed",
        entityType: "EnquiryItem",
        entityId: item.id,
        actorLabel: "sourcing",
        meta: { supplier: candidate.supplierName, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" },
      });
    }
  }
  return { prospects, drafts };
}
