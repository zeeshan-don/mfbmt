
import { db } from "../db";
import { buyerWordingResearchSource } from "../enquiries/buyerClarificationDraft";

type ProofInput = Parameters<typeof buyerWordingResearchSource>[0];
type Enquiry = ProofInput["enquiry"] & { contactId: string | null; rawText: string };
type Line = ProofInput["lines"][number];
type Lead = { supplier: string; sources: Array<"WORKSPACE_CATALOGUE" | "PRIOR_WRITTEN_QUOTE"> };

const sanitizeLabel = (input: string) => input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);

/**
 * Look for internal leads using the exact retained buyer wording without
 * converting old catalogue/history into a stock credit or a verified option.
 * No provider, mail, supplier/offer creation, reservation or normalized spec
 * substitution belongs in this pre-qualification step.
 */
export async function findBuyerWordingResearch(
  enquiry: Enquiry,
  line: Line,
  excluded: ReadonlySet<string>,
  now: Date,
): Promise<{ sourceDescription: string; leads: Lead[]; inventoryCatalogueMentions: number } | null> {
  const { organizationId } = enquiry;
  if (!enquiry.contactId) return null;
  const [message, buyer] = await Promise.all([
    db.message.findFirst({
      where: { organizationId, enquiryId: enquiry.id },
      select: { id: true, enquiryId: true, organizationId: true, direction: true, channel: true,
        bodyRetained: true, body: true, bodyTablesJson: true, subject: true, rawMeta: true, fromAddress: true },
    }),
    db.contact.findFirst({
      where: { id: enquiry.contactId, organizationId, kind: "CUSTOMER" },
      select: { organizationId: true, email: true, kind: true },
    }),
  ]);
  const address = message?.fromAddress.trim().toLowerCase();
  const domain = address?.split("@").at(-1);
  if (!message || !buyer || message.body !== enquiry.rawText || !address ||
      excluded.has(address) || Boolean(domain && (excluded.has(domain) || excluded.has("@" + domain))) ||
      !buyerWordingResearchSource({ enquiry, message, buyer, excluded: false, lines: [line], now })) return null;

  const sourceDescription = line.description.trim().replace(/\s+/g, " ");
  const contains = { contains: sourceDescription, mode: "insensitive" as const };
  const eligibility = { organizationId, status: "ACTIVE", doNotContact: false, bouncedAt: null, isDemo: false };
  const [catalogue, written, inventory] = await Promise.all([
    db.supplierProduct.findMany({
      where: { organizationId, isDemo: false, title: contains, supplier: eligibility },
      select: { supplier: { select: { id: true, name: true } } },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }], take: 20,
    }),
    db.supplierQuoteItem.findMany({
      where: { organizationId, description: contains, unitPrice: { gt: 0 },
        quote: { organizationId, status: "RESPONDED", supplier: eligibility,
          OR: [{ enquiryId: { not: enquiry.id } },
            { enquiryId: null, enquiryItem: { is: { organizationId, enquiryId: { not: enquiry.id } } } }] } },
      select: { quote: { select: { supplier: { select: { id: true, name: true } } } } },
      orderBy: { id: "asc" }, take: 20,
    }),
    db.product.findMany({
      where: { organizationId, isDemo: false, name: contains },
      select: { id: true }, orderBy: { id: "asc" }, take: 20,
    }),
  ]);
  const found = new Map<string, Lead>();
  function record(supplier: { id: string; name: string }, source: Lead["sources"][number]) {
    const name = sanitizeLabel(supplier.name);
    if (!name || /\b(?:test only|do not use|sample)\b/i.test(name)) return;
    const old = found.get(supplier.id);
    if (old) {
      if (!old.sources.includes(source)) old.sources.push(source);
    } else if (found.size < 8) {
      found.set(supplier.id, { supplier: name, sources: [source] });
    }
  }
  for (const row of catalogue) record(row.supplier, "WORKSPACE_CATALOGUE");
  for (const row of written) record(row.quote.supplier, "PRIOR_WRITTEN_QUOTE");
  return { sourceDescription, leads: [...found.values()], inventoryCatalogueMentions: inventory.length };
}

