import { db } from "../db";
import { currentAttachmentIntegrityDiagnostic, integrityContactSelect, integrityFilesSelect,
  integrityMessageSelect, readAttachmentIntegrityDiagnostic } from "../workflow/attachmentIntegrityDiagnostic";

type Candidate = Parameters<typeof currentAttachmentIntegrityDiagnostic>[0] & { items?: readonly {id?:string}[] };

/** Load durable evidence only for zero-product records carrying the narrow marker.
 * This changes presentation, not workflow/permission. Missing or changed evidence
 * leaves the original review visible. Calls are tenant-scoped through db. */
export async function currentIntegrityOnlyEnquiryIds(rows: readonly Candidate[]): Promise<ReadonlySet<string>> {
  const matches = new Set<string>();
  const candidates = rows.filter((row) => Array.isArray(row.items) && row.items.length === 0 && readAttachmentIntegrityDiagnostic(row));
  if (!candidates.length) return matches;
  const policy = await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(() => null);
  if (policy?.commercialWorkflow !== "OWNER_APPROVAL") return matches;
  const result = await db.enquiry.findMany({ where: {id:{in:candidates.map(row=>row.id)}}, select:{
    id:true, Message:{select:integrityMessageSelect}, contact:{select:integrityContactSelect}, attachments:{select:integrityFilesSelect},
  }}).catch(() => []);
  if (!Array.isArray(result)) return matches;
  const sources = new Map(result.map(source => [source.id, source]));
  for (const row of candidates) {
    const source = sources.get(row.id);
    if (source && typeof source.Message?.fromAddress === "string" &&
        (typeof source.contact?.email === "string" || source.contact?.email === null) &&
        Array.isArray(source.attachments) && source.attachments.every(file => file?.id) &&
        currentAttachmentIntegrityDiagnostic(row, 0, source.Message, source.contact, source.attachments, true)) {
      matches.add(row.id);
    }
  }
  return matches;
}
