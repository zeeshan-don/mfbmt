import { parseJson } from "../json";

export const optionCorrespondenceKinds = [
  "SUPPLIER_OPTIONS_REHEARSAL", "SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL",
];

type Correlation = { purpose?: unknown; commerciallyUsable?: unknown; enquiryId?: unknown; outboundId?: unknown; lineId?: unknown; lines?: unknown };
type Metadata = { mode?: unknown; from?: unknown; lineId?: unknown; members?: unknown };
type Reply = { correlationJson: string | null; inReplyTo: string | null; fromAddress: string; mailboxRole: string | null; mailboxAddress: string | null };
type Outbound = { id: string; relatedId: string | null; recipient: string; providerMessageId: string | null; metadataJson: string };
const id = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x === x.trim();

function ids(single: unknown, multiple: unknown): string[] | null {
  if (multiple === undefined) return id(single) ? [single] : null;
  if (!Array.isArray(multiple) || multiple.length === 0 || !multiple.every(id) || new Set(multiple).size !== multiple.length) return null;
  if (single != null && (multiple.length !== 1 || multiple[0] !== single)) return null;
  return multiple;
}

/** Display evidence only. A label cannot create an offer, authorize a price or make a proposal binding. */
export function optionReceipt(reply: Reply) {
  const claim = parseJson<Correlation | null>(reply.correlationJson, null);
  if (claim?.purpose !== "OPTION_PROPOSAL_ONLY" || claim.commerciallyUsable !== false) return null;
  if (reply.mailboxRole !== "PROCUREMENT" || !id(claim.outboundId) || !id(claim.enquiryId)) return null;
  const lines = ids(claim.lineId, claim.lines);
  return lines && { outboundId: claim.outboundId, enquiryId: claim.enquiryId, lines };
}

export function verifiedOptionCorrespondence(reply: Reply, out: Outbound) {
  const claim = optionReceipt(reply);
  if (!claim || out.id !== claim.outboundId || out.relatedId !== claim.enquiryId ||
      !out.providerMessageId || out.providerMessageId !== reply.inReplyTo?.trim().replace(/^<|>$/g, "") ||
      !out.recipient || out.recipient.toLowerCase() !== reply.fromAddress.toLowerCase()) return false;
  const meta = parseJson<Metadata | null>(out.metadataJson, null);
  if (meta?.mode !== "OPTIONS_ONLY" || !id(meta.from) || meta.from.toLowerCase() !== reply.mailboxAddress?.toLowerCase()) return false;
  if (meta.members !== undefined && !Array.isArray(meta.members)) return false;
  const members = Array.isArray(meta.members) ? meta.members.map(m => m && typeof m === "object" ? m.lineId : undefined) : undefined;
  const lines = ids(meta.lineId, members);
  return !!lines && claim.lines.every(line => lines.includes(line));
}
