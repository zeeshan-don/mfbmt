import { createHash } from "node:crypto";
import { normalizeOutreachEmail, supplierOutreachAddress } from "./outreachShortlist";
import type { TransportAttachment } from "./transport";

const spreadsheetMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const promisedWorkbook = /a spreadsheet with editable quotation columns is attached\b/i;

type BatchSupplier = {
  status: string;
  isDemo: boolean;
  doNotContact: boolean;
  bouncedAt: Date | null;
  email: string | null;
  contacts: readonly { email: string | null }[];
};

export function consolidatedRfqSupplierIsEligible(input: {
  queuedRecipient: string;
  pinnedBatchRecipient: string;
  batchStatus: string;
  supplier: BatchSupplier | null;
  excluded: readonly string[];
  requireCanonical?: boolean;
}): boolean {
  const recipient = normalizeOutreachEmail(input.queuedRecipient);
  const supplier = input.supplier;
  if (!recipient || recipient !== normalizeOutreachEmail(input.pinnedBatchRecipient) ||
      ["CANCELLED", "CLOSED"].includes(input.batchStatus) ||
      !supplier || supplier.doNotContact || supplier.bouncedAt || supplier.isDemo ||
      !["ACTIVE", "UNVERIFIED"].includes(supplier.status)) return false;
  const addresses = [supplier.email, ...supplier.contacts.map((entry) => entry.email)]
    .flatMap((address) => normalizeOutreachEmail(address) ?? []);
  const excluded = new Set(input.excluded.map(normalizeOutreachEmail));
  // Never substitute another currently listed address for the queued one.
  return addresses.includes(recipient) && !addresses.some((address) => excluded.has(address)) &&
    (input.requireCanonical === false || supplierOutreachAddress(supplier.email, supplier.contacts) === recipient);
}

type AttachmentHash = { filename: string; sha256: string; size: number };
type Result =
  | { ok: true; attachments: TransportAttachment[]; attachmentHashes: AttachmentHash[] }
  | { ok: false; reason: string; supplierSafetyHold: true };

function manifestArray(json: string | null | undefined): Record<string, unknown>[] | null {
  try {
    const parsed: unknown = json == null ? [] : JSON.parse(json);
    if (!Array.isArray(parsed) || !parsed.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry))) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Load the exact queued content or stop before claiming/sending, independently
 * of model availability. Missing content must never degrade to email-only. */
export async function verifiedSupplierDispatchAttachments(input: {
  attachmentsJson: string | null | undefined;
  attachmentStorageJson: string | null | undefined;
  companyRfq: boolean;
  body: string;
  html: string | null;
}, read: (path: string) => Promise<Buffer>): Promise<Result> {
  const hold = (detail: string): Result => ({
    ok: false, supplierSafetyHold: true,
    reason: `The queued supplier attachment could not be verified (${detail}). No email was sent; review or rebuild the draft.`,
  });
  const expected = manifestArray(input.attachmentsJson);
  const stored = manifestArray(input.attachmentStorageJson);
  if (!expected || !stored || expected.length !== stored.length) return hold("missing or invalid manifest");
  if (input.companyRfq && promisedWorkbook.test(`${input.body}\n${input.html ?? ""}`) &&
      !expected.some((entry) => typeof entry.filename === "string" && /\.xlsx$/i.test(entry.filename) && entry.contentType === spreadsheetMime)) {
    return hold("the promised workbook is missing from the manifest");
  }
  const attachments: TransportAttachment[] = [];
  const attachmentHashes: AttachmentHash[] = [];
  const names = new Set<string>();
  for (let idx = 0; idx < expected.length; idx++) {
    const { filename, contentType, size } = expected[idx]!;
    const entry = stored[idx]!;
    if (typeof filename !== "string" || !filename.trim() || names.has(filename.toLowerCase()) ||
        typeof contentType !== "string" || !contentType.trim() ||
        typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
        entry.filename !== filename || entry.contentType !== contentType || entry.sizeBytes !== size ||
        typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
        typeof entry.storagePath !== "string" || !entry.storagePath.trim()) return hold("invalid file metadata or missing storage reference");
    names.add(filename.toLowerCase());
    const content = await read(entry.storagePath).catch(() => null);
    if (!content) return hold("stored file is missing or unreadable");
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (content.length !== size || sha256 !== entry.sha256.toLowerCase()) return hold("stored file has changed");
    attachments.push({ filename, contentType, content });
    attachmentHashes.push({ filename, sha256, size });
  }
  return { ok: true, attachments, attachmentHashes };
}
