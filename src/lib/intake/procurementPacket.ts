import { visualCoverageIssue } from "./visualSourceCoverage";
import { decisiveCurrentIntent } from "../ai/currentMessageIntent";
import { finalizeItems, parseLineItems, type ExtractionOutput, type ItemDraft, type SourceDocument } from "../ai/extract";
import { attachRowEvidence } from "../ai/rowEvidence";
import { extractCustomerContext, extractResponseDeadline, hasProductEvidence, parseStatedDate, normalizeDescriptionForComparison } from "../ai/segmentation";
import { resolveIndustrialCategory } from "../catalog/industrialSpec";
import { hasValveTypePrefix } from "../catalog/categories";
import { valveOperationFromLine, valveTypeFromLine } from "../catalog/valveIntake";
import { normalizeSize } from "../catalog/normalize";
import { readDemandTable, type DemandRow } from "./procurementTable";
import { authoredBoltDescriptionConflict, indexedBodyNoteConflicts } from "./indexedBodyNoteConflicts";
import { indexTechnicalClauses, rankTechnicalClauses, type ClauseCandidate } from "./technicalClauses";

type Role = "PROCUREMENT_DEMAND" | "TECHNICAL_REFERENCE" | "CORRESPONDENCE" | "UNKNOWN";
type Decision = {
  sourceDocumentId: string;
  filename: string;
  role: Role;
  confidence: number;
  rationale: string;
  decision: "EXTRACT_ROWS" | "READ_DEMAND" | "ENRICH_ONLY" | "CONTEXT_ONLY" | "REVIEW" | "SKIP";
  documentType?: "TECHNICAL_SPECIFICATION";
};

type SourceRow = DemandRow & { sourceDocumentId: string; filename: string; key: string; tableId?: string };

export type FieldProvenance = {
  field: string;
  originalValue: string | null;
  value: string;
  sourceDocumentId: string;
  filename: string;
  page: number;
  section: string;
  quote: string;
  confidence: number;
  decision: "stated" | "validated" | "conflict";
};

export type PacketItem = ItemDraft & {
  sourceKey: string;
  procurementEvidence: SourceRow;
  technicalEvidence: FieldProvenance[];
  technicalCandidates: ClauseCandidate[];
  procurementIssues: string[];
  /** Literal body evidence only. Never used as an exact stock or RFQ match. */
  authoredFastenerWording?: AuthoredFastenerWording;
};

const specification = /technical specification|engineering standard|piping and pipeline valves|scope of this specification|manufacturer(?:'s)? catalog(?:ue)?|installation requirements|inspection and testing/i;
const normative = /\b(?:shall|must comply|applicable standards|table of contents|design requirements|normative references)\b/i;
const orderContext = /\b(?:material take[ -]?off|bill of quantit(?:y|ies)|purchase order|rfq (?:schedule|line items)|procurement schedule|material requisition|mto|boq)\b/i;
const sample = /(?:^|[\s(])(?:sample|example|illustrative|template|catalogue|catalog)\b/i;


const visualReferenceName = /\b(?:brochures?|catalog(?:ue)?s?|data ?sheets?|technical specifications?|company profiles?)\b/i;
const visualScheduleName = /\b(?:rfq|boq|mto|(?:material|purchase) requisition|line items?|(?:requested )?(?:items?|products?|parts?|materials?) (?:list|schedule)|bill of (?:materials|quantit(?:y|ies))|(?:quote|procurement) schedule)\b/i;
const quoteRequest = /\b(?:request for (?:a )?quot(?:ation|e)|(?:please|kindly|pls|(?:can|could|would) you)\s+(?:please\s+)?(?:quote|price|(?:send|provide|submit|share|offer)(?:\s+(?:me|us|your|a|the|best|competitive)){0,5}\s+(?:price|pricing|quote|quotation|offer)))\b/i;
const attachmentMention = /\b(?:attach(?:ed|ments?)|enclos(?:ed|ures?)|(?:see|shown in|listed in|from|as per|in) (?:the |this )?(?:images?|photos?|pictures?|scans?|screenshots?|sheets?))\b/i;
const visualMention = /\b(?:images?|photos?|pictures?|scans?|screenshots?)\b/i;
const demandMention = /\b(?:bom|boq|mto|(?:items?|products?|parts?|materials?) (?:list|schedule)|bill of materials|(?:requested|required) (?:items?|products?|parts?|materials?|quantities))\b/i;

const readableName = (filename: string) => filename.replace(/\.[a-z0-9]{1,8}$/i, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^a-z0-9]+/gi, " ").trim();

function isDecorativeImage(document: SourceDocument): boolean {
  // Inline placement and filenames cannot distinguish a quote screenshot from a logo.
  // A decoded single pixel cannot contain a readable product schedule.
  return document.kind === "image" && document.metadata?.frameCount === 1 &&
    document.metadata.width === 1 && document.metadata.height === 1 && !document.text.trim();
}

const completedTransaction = /\b(?:tax invoice|commercial invoice|delivery order|delivery note|packing list|goods received note|signed delivery|payment receipt)\b/i;

export const visualDemandIssue = (filename: string) => filename + ": Verify the image-derived products and quantities before sourcing.";

function visualScheduleCandidate(document: SourceDocument): boolean {
  if (!(document.kind === "image" || document.kind === "pdf") || !document.images?.some(Boolean) ||
    document.recoveredFromSaved || isDecorativeImage(document) || visualReferenceName.test(readableName(document.filename)) ||
    completedTransaction.test(readableName(document.filename)) || completedTransaction.test(document.text.slice(0, 360))) return false;
  if (document.kind !== "image") return true;
  const { width, height } = document.metadata ?? {};
  return !(typeof width === "number" && typeof height === "number" &&
    (width < 120 || height < 55 || (height < 150 && width / height > 5)));
}

function currentQuoteContext(email: { body: string; subject?: string | null }) {
  const body = email.body.slice(0, 12000).split(/^\s*(?:>|From\s*:|On .+ wrote:|[- ]{2,}(?:original|forwarded) message|(?:(?:thanks|thank you)[\t \u00a0]*(?:&|and)[\t \u00a0]*)?(?:kind regards|best regards|regards|sincerely)[\t \u00a0]*[,!]?[\t \u00a0]*\r?$)/im)[0];
  const subject = email.subject ?? "";
  const intent = decisiveCurrentIntent({hasAttachments:true}, {
    body,subject:"",hasHistory:false,authoredLineCount:body.split(/\r?\n/).length,
  });
  const bodyRequestsQuote = intent?.classification === "RFQ" || !intent && quoteRequest.test(body);
  const explicit = bodyRequestsQuote || quoteRequest.test(subject) || /\b(?:RFQ|quot(?:e|ation) request)\b/i.test(subject);
  return { body, subject, explicit, bodyRequestsQuote };
}
export function classifyProcurementPacket(
  documents: SourceDocument[],
  email: { id: string; body: string; subject?: string | null },
) {
  const decisions: Decision[] = [{
    sourceDocumentId: email.id, filename: "Email", role: "CORRESPONDENCE", confidence: 0.99,
    rationale: "Message metadata identifies the subject and body as correspondence.", decision: "CONTEXT_ONLY",
  }];
  const rows: SourceRow[] = [];
  const demandDocuments: SourceDocument[] = [];
  const visionReviewDocuments: SourceDocument[] = [];
  const quoteContext = currentQuoteContext(email);
  const visualCandidates = quoteContext.explicit ? documents.filter(visualScheduleCandidate) : [];
  const currentRequest = quoteContext.subject + " " + quoteContext.body;
  const mentionsAttachment = attachmentMention.test(currentRequest) && !/\bfor (?:your )?reference only\b/i.test(quoteContext.body);
  const singleFile = documents.filter((document) => !isDecorativeImage(document)).length === 1;
  const singleImageRequested = visualCandidates.length === 1 && (
    singleFile || visualMention.test(currentRequest) ||
    (demandMention.test(currentRequest) && documents.every((document) => document.kind === "image"))
  );
  // At most two explicitly associated companion images can be classified as
  // non-demand by both independent readers, handling unlabeled inline logos.
  const namedVisualSchedule = visualCandidates.some(doc=>
    currentRequest.toLowerCase().includes(doc.filename.toLowerCase()) ||
    (mentionsAttachment && visualScheduleName.test(readableName(doc.filename))),
  );
  const references: SourceDocument[] = [];
  const issues: string[] = [];
  for (const document of documents) {
    const sourceDocumentId = document.id ?? document.filename;
    const decision = (role: Role, confidence: number, rationale: string, outcome: Decision["decision"],
      documentType?: Decision["documentType"]) => {
      decisions.push({ sourceDocumentId, filename: document.filename, role, confidence, rationale, decision: outcome,
        ...(documentType ? { documentType } : {}) });
      if (outcome === "REVIEW") issues.push(`${document.filename}: ${rationale}`);
    };
    if (isDecorativeImage(document)) {
      decision("CORRESPONDENCE", 0.95, "The decoded single-pixel image contains no product schedule.", "SKIP");
      continue;
    }
    const preamble = document.text.slice(0, 14000);
    const isReference = specification.test(preamble) && (normative.test(preamble) || /catalog/i.test(preamble));
    const delimited = document.kind !== "excel" || ["CSV", "TSV"].includes(document.format ?? "");
    const sheets = (document.tables ?? []).filter((table) => delimited || table.workbook).map((table) => ({ table, ...readDemandTable(table, delimited) }));
    const schedules = sheets.filter((sheet) => sheet.rows.length > 0 && !sample.test(sheet.table.sheet ?? ""));
    const examplesOnly = sheets.some((sheet) => sheet.rows.length > 0) && schedules.length === 0;
    const forwarded = document.format === "MSG" || document.format === "EML";
    const messageSubject = typeof document.metadata?.subject === "string" ? document.metadata.subject : "";
    const directlyRequested = orderContext.test(preamble) ||
      /\b(?:request for quot(?:ation|e)|rfq\s*(?:#|no\b))/i.test(`${messageSubject} ${preamble}`);
    if (isReference) {
      references.push(document);
      const conflicting = schedules.length > 0 && directlyRequested && document.kind === "excel";
      decision("TECHNICAL_REFERENCE", conflicting ? 0.65 : 0.95,
        conflicting ? "Order schedule and technical-reference signals conflict." : "Technical title and standards or normative language identify supporting material.",
        conflicting ? "REVIEW" : "ENRICH_ONLY",
        /\btechnical specification\b|\b(?:piping and pipeline valves)\b/i.test(preamble) && normative.test(preamble)
          ? "TECHNICAL_SPECIFICATION" : undefined);
      continue;
    }
    if (examplesOnly || (sample.test(preamble.slice(0, 450)) && !directlyRequested)) {
      decision("TECHNICAL_REFERENCE", 0.88, "The document identifies its tables as examples, templates or catalogue material.", "SKIP");
      continue;
    }
    if (schedules.length && (document.kind === "excel" || directlyRequested)) {
      const ambiguous = schedules.some((sheet) => sheet.issues.length > 0);
      decision("PROCUREMENT_DEMAND", ambiguous ? 0.79 : 0.96,
        ambiguous ? "Demand rows are identifiable, but multiple columns claim the same role." : "A populated schedule maps product descriptions to a requested quantity column.",
        "EXTRACT_ROWS");
      if (ambiguous) issues.push(`${document.filename}: ambiguous schedule columns.`);
      for (const { table, rows: entries } of schedules) {
        for (const row of entries) rows.push({
          ...row, sourceDocumentId, filename: document.filename,
          ...(table.pdf ? { tableId: table.id } : {}),
          key: JSON.stringify([sourceDocumentId, table.sheet, table.page, table.slide, row.rowNumber,
            ...(table.pdf ? [table.id] : [])]),
        });
      }
      const unmapped = sheets.filter((sheet) => !sheet.recognized && !sample.test(sheet.table.sheet ?? "") &&
        (orderContext.test(sheet.table.sheet ?? "") || (sheet.table.workbook?.rows.length ?? 0) > 2));
      if (unmapped.length) issues.push(`${document.filename}: check unmapped sheets (${unmapped.map(({ table }) => table.sheet).join(", ")}).`);
      continue;
    }
    const flattenedSchedule = /\b(?:description|particulars)\b.{0,180}\b(?:qty|quantity)\b/i.test(preamble.replace(/\n/g, " "));
    const explicitLines = /\b(?:quote|rfq|enquir|offer)\w*\b/i.test(`${email.subject ?? ""} ${email.body}`) &&
      preamble.split(/\r?\n/).some((line) =>
        /^\s*\d+(?:[.,]\d+)?\s+(?:pcs?|each|nos|ea|sets?|kg|lot)\b/i.test(line) && hasProductEvidence(line));
    if (document.kind !== "excel" && ((directlyRequested && flattenedSchedule) || (explicitLines && !forwarded)) && !sample.test(preamble.slice(0, 450))) {
      demandDocuments.push(document);
      if (document.kind === "image") {
        visionReviewDocuments.push(document);
        issues.push(visualDemandIssue(document.filename));
        const coverage = visualCoverageIssue(document);
        if (coverage) issues.push(document.filename + ": " + coverage);
      }
      decision("PROCUREMENT_DEMAND", 0.85, "A demand schedule or explicitly quantified product line supports a document demand reading.", "READ_DEMAND");
      continue;
    }
    if (visualCandidates.includes(document)) {
      const nameMentioned = Boolean(document.filename && currentRequest.toLowerCase().includes(document.filename.toLowerCase()));
      const labelSuggestsSchedule = visualScheduleName.test(readableName(document.filename)) || flattenedSchedule;
      // If several files are present, a generic "please quote attached" does
      // not tell us which of them is demand. Require a filename, schedule
      // signal, or unambiguous reference to the single image.
      const { width, height } = document.metadata ?? {};
      // A short quote request often contains the schedule as its only large
      // image, without literally saying "attached". This widens reading only.
      const soleSubstantialPhoto = document.kind === "image" && singleFile && quoteRequest.test(quoteContext.body) &&
        !/\b(?:for (?:your )?reference only|do not quote|no quote needed)\b/i.test(quoteContext.body) &&
        typeof width === "number" && typeof height === "number" && width >= 300 && height >= 140 && width / height <= 5;
      // A short, explicit current request can send an image-only packet with
      // no written attachment marker. Read its bounded substantial images as
      // candidates. Other images remain unresolved until separately accounted
      // for; neither size nor the mere presence of an image can release a hold.
      const implicitImagePacket = document.kind === "image" && quoteContext.bodyRequestsQuote &&
        quoteContext.body.length <= 420 && visualCandidates.length <= 3 &&
        documents.every(doc=>doc.kind==="image") &&
        visualCandidates.some(doc=>{
          const size = doc.metadata;
          return typeof size?.width==="number" && typeof size.height==="number" &&
            size.width >= 300 && size.height >= 140 && size.width / size.height <= 5;
        }) &&
        !/\b(?:for (?:your )?reference only|do not quote|no quote needed)\b/i.test(quoteContext.body);
      const companionPhoto = namedVisualSchedule && visualCandidates.length <= 3 && document.kind === "image";
      if (nameMentioned || (mentionsAttachment && (labelSuggestsSchedule || singleImageRequested)) || soleSubstantialPhoto || companionPhoto || implicitImagePacket) {
        demandDocuments.push(document);
        visionReviewDocuments.push(document);
        decision("UNKNOWN", 0.55, "The quote request points to an image or scan that may contain the product list. Read the image and verify the products and quantities before sourcing.", "READ_DEMAND");
        issues.push(visualDemandIssue(document.filename));
        const coverage = visualCoverageIssue(document);
        if (coverage) issues.push(document.filename + ": " + coverage);
        continue;
      }
    }
    if (forwarded) {
      decision("CORRESPONDENCE", 0.97, "Forwarded message without an identifiable procurement schedule.", "CONTEXT_ONLY");
      continue;
    }
    decision("UNKNOWN", 0.35, "No sufficiently clear procurement schedule or technical-reference structure was found.", "REVIEW");
  }
  return { decisions, rows, demandDocuments, visionReviewDocuments, references, issues };
}

const valueOf = (row: SourceRow, field: string) => row.fields[field]?.value?.toString().trim() || null;

function sourceSpecs(row: SourceRow): Record<string, string> {
  const specs: Record<string, string> = {};
  for (const [header, cell] of Object.entries(row.otherFields ?? {})) {
    const value = cell.value == null ? "" : String(cell.value).trim();
    if (!value) continue;
    const name = header.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "column";
    let key = `source_${name}`;
    const suffix = `_${cell.address.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    while (Object.hasOwn(specs, key)) key += suffix;
    specs[key] = value;
  }
  return specs;
}

function statedSize(row: SourceRow): string | null {
  const value = valueOf(row, "size");
  const unit = row.headers.find((column) => column.field === "size")?.unit;
  if (value && /^(?:\d+(?:\.\d+)?(?:[ -]\d+\/\d+)?|\d+\/\d+)$/.test(value) && unit) return unit === "DN" ? `DN ${value}` : `${value} ${unit}`;
  return value;
}

function demandCategory(description: string): string | null {
  // "DUAL CHK WAF" or "GATE FLG" names the valve first and the end connection
  // second. Without this, the word "flange" in the body made the row a flange.
  if (hasValveTypePrefix(description)) return "Valves";
  if (/\b(?:pipes?|tubing|tubes?)\b/i.test(description) && !/\b(?:valves?|fittings?|elbow|tee|reducer|flanges?|gaskets?)\b/i.test(description)) return "Pipes";
  if (/\b(?:valves?|vlv)\b/i.test(description) && !/\b(?:gaskets?|insulation kits?|valve spares?)\b/i.test(description)) return "Valves";
  if (/\b(?:pumps?)\b/i.test(description)) return "Pumps";
  if (/\b(?:transmitters?|thermocouples?|flowmeters?|gauges?|instrumentation)\b/i.test(description)) return "Instrumentation";
  if (/\b(?:electrical|circuit breakers?|cables?|relays?|fuses?)\b/i.test(description)) return "Electrical";
  if (/\b(?:compressors?|heat exchangers?|equipment)\b/i.test(description)) return "Equipment";
  return resolveIndustrialCategory(description);
}

const technicalFields = {
  standard: "applicable standard|design standard|standard",
  material: "body material|material",
  pressureRating: "pressure class|pressure rating",
  size: "nps|size|nominal size",
  endConnection: "end connection|connection",
  trimMaterial: "trim material",
  testing: "inspection and testing|testing",
  certification: "certification|certificate",
  operation: "operation",
};

function equivalent(field: string, left: string, right: string): boolean {
  const canonical = (value: string) => value.toLowerCase().replace(/["”]/g, "in")
    .replace(field === "pressureRating" ? /\b(?:class|cl)\b|#/g : /\b(?:astm)\b/g, "")
    .replace(/[^a-z0-9./]/g, "");
  return canonical(field === "size" ? normalizeSize(left) ?? left : left) ===
    canonical(field === "size" ? normalizeSize(right) ?? right : right);
}

function technicalLink(row: SourceRow) {
  const tag = valueOf(row, "tag") ?? valueOf(row, "partNumber");
  if (tag && /^[A-Z0-9][A-Z0-9._/-]{2,79}$/i.test(tag) && !/^\d+$/.test(tag)) {
    return { key: tag.toUpperCase(), label: "equipment tag|valve tag|tag|part (?:no\\.?|number)", value: tag };
  }
  const item = valueOf(row, "itemNumber");
  const schedule = valueOf(row, "scheduleReference");
  if (item && /^[A-Z0-9._/-]{1,30}$/i.test(item) && schedule && /^[A-Z0-9._/-]{3,70}$/i.test(schedule)) {
    return { key: JSON.stringify([schedule.toUpperCase(), item.toUpperCase()]),
      label: "item (?:no\\.?|number)|line (?:no\\.?|number)|item", value: item, schedule };
  }
  return null;
}

function technicalEvidence(row: SourceRow, baseline: ItemDraft, references: SourceDocument[], uniqueTags: Set<string>) {
  const link = technicalLink(row);
  if (!link || !uniqueTags.has(link.key)) return [];

  const evidence: FieldProvenance[] = [];
  const escaped = link.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const anchor = new RegExp(`^\\s*(?:${link.label})\\s*[:=]\\s*${escaped}\\s*$`, "im");
  const stated = { ...baseline, ...baseline.industrialSpec?.attributes, ...baseline.otherSpecs } as Record<string, unknown>;
  for (const doc of references) {
    for (const { page, text } of doc.pages ?? []) {
      if (sample.test(text)) continue;
      for (const section of text.split(/\n\s*\n/)) {
        const lines = section.trim().split(/\r?\n/);
        const labels = lines.filter((line) => new RegExp(`^\\s*(?:${link.label})\\s*[:=]`, "i").test(line));
        if (!anchor.test(section) || labels.length !== 1) continue;
        if (link.schedule && !lines.some((line) =>
          line.match(/^\s*(?:schedule|drawing|datasheet|document) (?:ref|reference|no|number)\s*[:=]\s*(.*?)\s*$/i)?.[1].toUpperCase() === link.schedule.toUpperCase()
        )) continue;
        const sectionLabel = labels[0].trim();
        const identity = lines.find((line) => /^\s*(?:valve type|item description|description)\s*:/i.test(line));
        if (identity) {
          const statedIdentity = identity.slice(identity.indexOf(":") + 1).trim();
          const tokens = normalizeDescriptionForComparison(statedIdentity).split(" ").filter(Boolean);
          const sourceTokens = new Set(normalizeDescriptionForComparison(baseline.description).split(" "));
          const similarity = tokens.filter((token) => sourceTokens.has(token)).length / Math.max(1, tokens.length);
          const statedCategory = demandCategory(statedIdentity);
          if (similarity < 0.6 || (statedCategory && baseline.category && statedCategory !== baseline.category)) {
            evidence.push({ field: "product_identity", value: statedIdentity, originalValue: baseline.description,
              sourceDocumentId: doc.id ?? doc.filename, filename: doc.filename, page, section: sectionLabel, quote: identity.trim(),
              confidence: 0.94, decision: "conflict" });
            continue;
          }
        }
        for (const [field, aliases] of Object.entries(technicalFields)) {
          const pattern = new RegExp(`^\\s*(?:${aliases})\\s*[:=]\\s*(\\S.{0,155}?)\\s*$`, "i");
          for (const line of lines) {
            const value = line.match(pattern)?.[1];
            if (!value || /\b(?:refer to|see (?:section|table)|as applicable|to be confirmed|n\/?a)\b/i.test(value)) continue;
            const original = stated[field];
            const originalValue = typeof original === "string" && original ? original : null;
            evidence.push({ field, value, originalValue, sourceDocumentId: doc.id ?? doc.filename, filename: doc.filename, page,
              section: sectionLabel, quote: line.trim(), confidence: 0.94,
              decision: originalValue ? equivalent(field, originalValue, value) ? "validated" : "conflict" : "stated" });
          }
        }
      }
    }
  }
  for (const entry of evidence) {
    if (evidence.some((other) => other.field === entry.field && (!equivalent(entry.field, entry.value, other.value) || other.decision === "conflict"))) {
      entry.decision = "conflict";
    }
  }
  return evidence;
}

/**
 * A verified authored-body row may spell the noun before its qualifier and
 * put the standard in its own additional-details cell. Bind that single
 * corroborated product identity without flattening metadata or adjacent rows.
 */
function verifiedBodyHexBolt(row: SourceRow) {
  if (row.issues.length || valueOf(row, "standard")) return null;
  const noun = row.description.trim().match(/^(?:bolts?[\s,;:\-]+hex(?:agon(?:al)?)?(?:[\s,;:\-]+head)?|hex(?:agon(?:al)?)?(?:[\s,;:\-]+head)?[\s,;:\-]+bolts?)\b/i)?.[0];
  if (!noun) return null;
  const detailCells = Object.entries(row.otherFields ?? {}).filter(([column]) =>
    /^(?:additional details|additional description|technical details)(?:\s+\[[A-Z]+\d+\])?$/i.test(column.trim()));
  if (detailCells.length !== 1) return null;
  const cell = detailCells[0][1];
  if (cell.hidden || cell.mergedFrom || cell.formula || typeof cell.value !== "string") return null;
  const detail = cell.value.trim();
  const combined = row.description + " " + detail;
  if (/\b(?:not|except|alternative|instead|equivalent|reference only|replac\w*|substitut\w*|or|nuts?|washers?|studs?|anchors?|assembl\w*|kits?|socket|allen|u[ -]?bolts?|t[ -]?bolts?|countersunk|flanged?|partial(?:ly)?)\b/i.test(combined)) return null;
  const standard = detail.match(/\bDIN\s*933\b/i)?.[0];
  if (!standard || /\bDIN\s*933\s*[/–-]\s*\d/i.test(detail)) return null;
  // More than one standards token may express a different design or an
  // alternative. Keep the existing hold rather than choose between them.
  const standards = [...combined.matchAll(/\b(?:DIN|ISO|ASTM|ASME|ANSI|JIS|BS(?:\s+EN)?|EN)\s*[.-]?\s*[A-Z]?\d{2,6}(?:[-.:]\d+)?\b/gi)];
  if (standards.length !== 1 || !/^DIN\s*933$/i.test(standards[0][0])) return null;
  return { noun, standard };
}

export type AuthoredFastenerWording = {
  scope: "AUTHORED_BODY_DESCRIPTION_ONLY";
  sourceDocumentId: string;
  rowRef: string;
  statedKind: "SELF_LOCKING_NUT" | "TAPPING_BOLT" | "NUT_BOLT_PAIR";
  statedPhrase: string;
  canonicalFamily: "LOCK_NUT" | null;
  materialLiteral: string | null;
  threadCoverageLiteral: string | null;
};

/** Descriptive observations from the proved description cell only.
 * A pair is not a stock SKU, a tapping bolt is not a hex bolt, and naming a
 * lock nut doesn't name its locking mechanism or all of its specifications. */
function authoredFastenerWording(row: SourceRow, rowRef: string): AuthoredFastenerWording | null {
  if(row.issues.length || row.quantity==null || row.quantity<=0 || !row.unit || row.description.length>240) return null;
  const description=row.description.trim();
  if(/\b(?:not|except|excluding|instead|alternatives?|either|or|equivalent|without|suitable for|for use with|refer to|substitut\w*)\b|[<>@\r\n]/i.test(description)) return null;
  const lead=/^(SS|MS)\s+/i.exec(description);
  const product=description.slice(lead?.[0].length??0);
  const candidates: [AuthoredFastenerWording["statedKind"],RegExp][]=[
    ["SELF_LOCKING_NUT",/^self[ -]+locking\s+nuts?\b/i],
    ["TAPPING_BOLT",/^tapping\s+bolts?\b/i],
    ["NUT_BOLT_PAIR",/^(?:nuts?\s*(?:&|\+|and\b)\s*bolts?|bolts?\s*(?:&|\+|and\b)\s*nuts?)\b/i],
  ];
  for(const [statedKind,pattern] of candidates){
    const noun=pattern.exec(product)?.[0];
    if(!noun)continue;
    const rest=product.slice(noun.length);
    if(/\b(?:bolts?|nuts?|washers?|studs?|rods?|screws?|anchors?)\b|[&+]/i.test(rest))return null;
    const written=[...rest.matchAll(/\bfull(?:y)?[ -]+thread(?:ed)?\b/gi)];
    const threadCoverageLiteral=statedKind==="TAPPING_BOLT"&&written.length===1&&
      !/\b(?:half|partial(?:ly)?|part)[ -]+thread(?:ed)?\b/i.test(rest)?written[0][0]:null;
    return {scope:"AUTHORED_BODY_DESCRIPTION_ONLY",sourceDocumentId:row.sourceDocumentId,rowRef,
      statedKind,statedPhrase:noun,canonicalFamily:statedKind==="SELF_LOCKING_NUT"?"LOCK_NUT":null,
      materialLiteral:lead?.[1]??null,threadCoverageLiteral};
  }
  return null;
}

function finalizeRow(row: SourceRow, references: SourceDocument[], uniqueTags: Set<string>, clauses: ClauseCandidate[],
  verifiedAuthoredBodyDocumentId?: string): PacketItem {
  const description = row.description.trim() ? row.description : `Unspecified product (row ${row.rowNumber})`;
  const sourceRef = [row.filename, row.sheet ? `sheet "${row.sheet}"` : null, row.page ? `page ${row.page}` : null,
    row.tableId ? `table ${row.tableId.split(":").at(-1)}` : null, `row ${row.rowNumber}`].filter(Boolean).join(" ");
  const category = demandCategory(description);
  const authoredWording = verifiedAuthoredBodyDocumentId === row.sourceDocumentId && row.filename === "Email body"
    ? authoredFastenerWording(row,sourceRef) : null;
  const bodyHexBolt = verifiedAuthoredBodyDocumentId === row.sourceDocumentId && row.filename === "Email body"
    ? verifiedBodyHexBolt(row) : null;
  const material = valueOf(row, "material") ?? description.match(/\b(?:A351\s+(?:CF8M|CF3M|CF8|CF3)|(?:SS\s*)?(?:316L|304L)|A216\s+WCB)\b/i)?.[0];
  const input = {
    description, quantity: row.quantity, unit: row.unit, sourceRef, category,
    size: statedSize(row), material, grade: valueOf(row, "grade"),
    pressureRating: valueOf(row, "pressureRating") ?? description.match(/\b\d{2,4}\s*#/)?.[0],
    standard: valueOf(row, "standard") ?? (bodyHexBolt ? "DIN 933" : null), schedule: valueOf(row, "schedule"),
    otherSpecs: Object.fromEntries([
      ...Object.entries({
        certification: valueOf(row, "certification"),
        endConnection: valueOf(row, "endConnection"),
        partNumber: valueOf(row, "partNumber"),
        secondarySize: valueOf(row, "secondarySize"),
        missingDrawing: valueOf(row, "missingDrawing"),
      }).filter((entry): entry is [string, string] => Boolean(entry[1])),
      ...Object.entries(sourceSpecs(row)),
    ]),
    missingFields: row.description.trim() ? [] : ["Product identity"],
    confidence: { description: row.description.trim() ? 0.98 : 0.2, quantity: row.quantity == null ? 0 : 0.96, unit: row.unit == null ? 0 : 0.96 },
  };
  // Only the exact indexed note from a proved current authored body is a
  // source role. Never feed attachment/reference text or model-assigned notes
  // into the bolt/nut/washer attribute normalizer.
  const externalNotes = Object.entries(row.otherFields ?? {})
    .filter(([header, cell]) => /^external\s+note$/i.test(header.trim()) && !!String(cell.value ?? "").trim());
  const verifiedFastenerNote = verifiedAuthoredBodyDocumentId === row.sourceDocumentId && row.filename === "Email body" &&
    !row.issues.length && externalNotes.length === 1
    ? { sourceRef, text: String(externalNotes[0][1].value) }
    : undefined;
  const options = { strictUnits: true, industrial: true, verifiedFastenerNote };
  const [baseline] = finalizeItems([input], options);
  const linked = technicalEvidence(row, baseline, references, uniqueTags);
  const support = Object.fromEntries(linked.filter((entry) => entry.decision === "stated").map((entry) => [entry.field, entry.value]));
  // Size remains a demand attribute. A tagged datasheet may validate a stated size.
  const [finalized] = finalizeItems([{
    ...input, material: input.material ?? support.material, standard: input.standard ?? support.standard,
    pressureRating: input.pressureRating ?? support.pressureRating,
    otherSpecs: {
      ...Object.fromEntries(Object.entries(support).filter(([field]) => ["endConnection", "trimMaterial", "testing", "certification", "operation"].includes(field))),
      ...input.otherSpecs,
    },
  }], options);
  const [normalized] = attachRowEvidence([finalized], [{ ref: sourceRef, text: description }]);
  if (bodyHexBolt && finalized.fastenerSpec?.type === "HEX_BOLT" && normalized.sourceEvidence) {
    // The parser already recognized the bolt family, but row evidence only
    // knows the qualifier-first wording by default. This exact pair proves
    // the source's reversed wording without changing the original title.
    const provenance = { ...finalized.fastenerSpec.provenance };
    if (provenance.type) provenance.type = { ...provenance.type, originalValue: bodyHexBolt.noun };
    if (provenance.standard) provenance.standard = { ...provenance.standard, originalValue: bodyHexBolt.standard };
    normalized.fastenerSpec = { ...finalized.fastenerSpec, provenance };
    normalized.missingFields = normalized.missingFields.filter((field) => field !== "Product type");
    const evidence = normalized.sourceEvidence;
    normalized.sourceEvidence = { ...evidence, productType: {
      stated: "HEX BOLT", ambiguous: false, restored: false, reviewRequired: false,
    }, reviewRequired: evidence.finish?.reviewRequired ?? true, note: evidence.finish?.disagreement ? evidence.note : null };
  }
  if (input.size) normalized.size = /^DN\s/i.test(input.size) ? input.size : normalizeSize(input.size) ?? input.size;
  const procurementIssues = [...row.issues];
  const sourceNote = row.otherFields?.["External note"]?.value;
  const noteConflicts = verifiedAuthoredBodyDocumentId === row.sourceDocumentId &&
    row.filename === "Email body" && typeof sourceNote === "string" &&
    /^;\s*item\s+(?:text|note)\s*:/i.test(sourceNote) ? indexedBodyNoteConflicts(row.description, sourceNote) : [];
  if (verifiedAuthoredBodyDocumentId === row.sourceDocumentId && row.filename === "Email body" && row.issues.length===0) {
    for (const conflict of authoredBoltDescriptionConflict(row.description)) {
      if(!noteConflicts.some(v=>v.field===conflict.field)) noteConflicts.push(conflict);
    }
  }
  const conflictReasons = new Map(noteConflicts.map(conflict => [
    "technical_conflict:" + conflict.field, conflict.reason,
  ]));
  for (const {field, reason} of noteConflicts) {
    procurementIssues.push("technical_conflict:" + field);
    // Leave the written product text and note intact, but do not publish
    // a guessed canonical specification where original evidence conflicts.
    if (field === "lengthMm") {
      const normalizedLength = normalized.fastenerSpec?.lengthMm;
      const duplicateLength = normalized.size?.match(/^\s*(\d+(?:\.\d+)?)\s*mm\s*$/i)?.[1];
      if (normalizedLength != null && Number(duplicateLength) === normalizedLength) normalized.size = null;
    } else {
      normalized.grade = null;
    }
    if (normalized.fastenerSpec) {
      const provenance = { ...normalized.fastenerSpec.provenance };
      delete provenance[field === "lengthMm" ? "lengthMm" : "propertyClass"];
      normalized.fastenerSpec = { ...normalized.fastenerSpec, provenance,
        [field === "lengthMm" ? "lengthMm" : "propertyClass"]: null,
        reviewNotes: [...(normalized.fastenerSpec.reviewNotes ?? []).slice(0,8), reason],
      };
    }
    normalized.missingFields = [...new Set([...normalized.missingFields, field === "lengthMm" ? "Length" : "Grade"])];
  }
  for (const entry of linked) if (entry.decision === "conflict") procurementIssues.push(`technical_conflict:${entry.field}`);
  if (!category && normalized.category === "Other Industrial Supplies") procurementIssues.push("category_uncertain");
  const review = procurementIssues.filter((issue) => !["quantity_missing_or_invalid", "unit_missing_or_invalid"].includes(issue));
  return {
    ...normalized, description, sourceEvidence: normalized.sourceEvidence ? { ...normalized.sourceEvidence, originalDescription: row.description } : undefined, category: category ?? normalized.category, sourceKey: row.key,
    procurementEvidence: row, technicalEvidence: linked,
    ...(authoredWording ? { authoredFastenerWording:authoredWording } : {}),
    technicalCandidates: rankTechnicalClauses(description, category, clauses),
    procurementIssues: [...new Set(procurementIssues)],
    ...(review.length ? { rowReview: {
      flags: [...new Set([...(normalized.rowReview?.flags ?? []), ...review])],
      reasons: [...new Set([...(normalized.rowReview?.reasons ?? []), ...review.map(issue=>conflictReasons.get(issue) ?? issue)])],
      rowIndex: row.rowNumber, unsure: true,
    } } : {}),
  };
}

export function verifyProcurementRows(rows: SourceRow[], items: PacketItem[], references?: SourceDocument[]) {
  const sources = new Map(rows.map((row) => [row.key, row]));
  const seen = new Set<string>();
  const issues: Array<{ key: string; code: string }> = [];
  for (const item of items) {
    const row = sources.get(item.sourceKey);
    const flag = (code: string) => issues.push({ key: item.sourceKey, code });
    if (seen.has(item.sourceKey)) flag("duplicate_source_row");
    seen.add(item.sourceKey);
    if (!row) {
      flag("unsupported_source_row");
      continue;
    }
    if (item.procurementEvidence.sourceDocumentId !== row.sourceDocumentId || item.procurementEvidence.rowNumber !== row.rowNumber ||
      item.procurementEvidence.sheet !== row.sheet || (row.description.trim() && item.description !== row.description)) flag("row_mapping_mismatch");
    if (item.quantity !== row.quantity) flag("quantity_source_mismatch");
    if ((item.unit ?? null) !== row.unit) flag("unit_source_mismatch");
    if (valueOf(row, "size") && (!item.size || !equivalent("size", item.size, statedSize(row) ?? ""))) flag("size_source_mismatch");
    if (valueOf(row, "secondarySize") && item.otherSpecs?.secondarySize !== valueOf(row, "secondarySize")) flag("secondary_size_source_mismatch");
    if (valueOf(row, "missingDrawing") && item.otherSpecs?.missingDrawing !== valueOf(row, "missingDrawing")) flag("missing_drawing_source_mismatch");
    if (valueOf(row, "certification") && item.otherSpecs?.certification !== valueOf(row, "certification")) flag("certification_source_mismatch");
    for (const [key, value] of Object.entries(sourceSpecs(row))) {
      if (item.otherSpecs?.[key] !== value) flag(`source_field_mismatch:${key}`);
    }
    const expected = demandCategory(row.description);
    if (expected && expected !== item.category) flag("category_source_mismatch");
    // A coarse "Valves" category is not enough: a check valve must never
    // inherit the type or operation of an adjacent gate valve.
    if (item.industrialSpec?.category === "Valves") {
      const attributes = item.industrialSpec.attributes;
      const type = valveTypeFromLine(row.description);
      if (type && type !== attributes.valveType?.toLowerCase()) flag("valve_type_source_mismatch");
      const linkedOperations = item.technicalEvidence.filter(({ field, decision }) => field === "operation" && decision !== "conflict");
      const operation = valveOperationFromLine(row.description) ?? linkedOperations[0]?.value;
      if (attributes.operation && !linkedOperations.length && !operation && /hand[ -]*wheel|lever|pneumatic|electric/i.test(attributes.operation)) {
        // Unknown wording is reviewed rather than silently accepted as a
        // neighboring product's explicit operation.
        const literal = attributes.operation.toLowerCase().replace(/[^a-z0-9]/g, "");
        const original = Object.values(row.fields).concat(Object.values(row.otherFields ?? {}))
          .map((cell) => String(cell.value ?? "")).join(" ").toLowerCase().replace(/[^a-z0-9]/g, "");
        if (!original.includes(literal)) flag("unsupported_valve_operation");
      } else if (operation && attributes.operation && !equivalent("operation", attributes.operation, operation)) {
        flag("valve_operation_source_mismatch");
      }
    }
    for (const [source, field] of [["material", "material"], ["grade", "grade"], ["pressureRating", "pressureRating"],
      ["standard", "standard"], ["schedule", "schedule"]] as const) {
      const stated = valueOf(row, source);
      const actual = item[field];
      if (stated && (!actual || !equivalent(field, actual, stated))) flag(`${field}_source_mismatch`);
    }
    if (references) {
      const key = technicalLink(row)?.value;
      if (item.technicalEvidence.some((entry) => {
        const document = references.find((reference) => (reference.id ?? reference.filename) === entry.sourceDocumentId);
        const page = document?.pages?.find((source) => source.page === entry.page);
        return !key || !page || sample.test(page.text) || !entry.section.toUpperCase().endsWith(key.toUpperCase()) ||
          !page.text.includes(entry.section) || !page.text.includes(entry.quote);
      })) flag("unsupported_technical_evidence");
    }
  }
  for (const row of rows) if (!seen.has(row.key)) issues.push({ key: row.key, code: "missing_source_row" });
  return issues;
}

export function extractProcurementRows(packet: ReturnType<typeof classifyProcurementPacket>,
  options: { verifiedAuthoredBodyDocumentId?: string } = {}) {
  const tagCounts = new Map<string, number>();
  for (const row of packet.rows) {
    const value = technicalLink(row)?.key;
    if (value) tagCounts.set(value, (tagCounts.get(value) ?? 0) + 1);
  }
  const uniqueTags = new Set([...tagCounts].filter(([, count]) => count === 1).map(([tag]) => tag));
  const clauses = indexTechnicalClauses(packet.references);
  const candidates = packet.rows.map((row) => finalizeRow(row, packet.references, uniqueTags, clauses, options.verifiedAuthoredBodyDocumentId));
  const verification = verifyProcurementRows(packet.rows, candidates, packet.references);
  const supplied = new Set<string>();
  const items = candidates.filter((item) => {
    const codes = verification.filter((issue) => issue.key === item.sourceKey).map((issue) => issue.code);
    if (supplied.has(item.sourceKey) || codes.includes("unsupported_source_row")) return false;
    supplied.add(item.sourceKey);
    if (codes.length) {
      item.procurementIssues.push(...codes);
      item.rowReview = { flags: [...(item.rowReview?.flags ?? []), ...codes], reasons: codes, unsure: true };
    }
    return true;
  });
  return { items, verification, rejectedCandidates: candidates.filter((candidate) => !items.includes(candidate)) };
}

export function correspondenceExtraction(email: { id: string; body: string; subject?: string | null }, items: ItemDraft[]): ExtractionOutput {
  const context = extractCustomerContext({ body: email.body, subject: email.subject });
  const date = (line: string | undefined) => {
    if (!line) return null;
    const iso = parseStatedDate(line);
    const parsed = iso ? new Date(iso) : null;
    return iso && parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
  };
  const bodyDeadline = extractResponseDeadline(email.body);
  const deadline = bodyDeadline ?? extractResponseDeadline(email.subject ?? "");
  const field = (label: string) => email.body.match(new RegExp(`^(?:${label})\\s*[:–-]\\s*(.+)$`, "im"))?.[1].trim() ?? null;
  const delivery = field("required[- ]by|delivery date|required delivery date");
  const projectName = field("project(?: name)?|tender(?: title)?");
  const customerName = field("customer(?: name)?|client");
  return {
    source: "structured", items,
    extraction: {
      isRfq: true, classification: "RFQ", classificationConfidence: items.length ? 0.96 : 0.55,
      classificationReason: "Procurement demand sourced from verified schedules. Correspondence kept as enquiry context.",
      items, unreadableParts: [], customerContext: { ...context, deliveryLocation: field("delivery(?: location| site| address)") ?? context.deliveryLocation, projectName, messageId: email.id },
      customerName, deliveryDate: date(delivery ?? undefined),
      responseDeadline: deadline?.iso ?? null,
      responseDeadlineEvidence: deadline ? { field: "responseDeadline", value: deadline.text,
        sourceRef: `${email.id} ${bodyDeadline ? "body" : "subject"}`, quote: deadline.source } : null,
    },
  };
}

/** Preserve direct purchase requests in message-only workflows. */
export function hasExplicitMessageDemand(body: string): boolean {
  if (parseLineItems(body, "Email body").some((item) => item.quantity != null && item.quantity > 0)) return true;

  // This only lets the original text reach the extractor. Do not turn the
  // matched number or words into a product, or treat this as permission to source.
  return body.split(/\r?\n/).some((line) => {
    const ask = line.match(/^\s*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|(?:please|kindly|pls)\s+)(?:quote|price|provide\s+(?:a\s+)?(?:quote|quotation)\s+for)\s+(?:for\s+)?([^?\n]+)/i);
    if (!ask) return false;
    const quantified = ask[1].match(/^([1-9]\d*(?:,\d{3})*(?:\.\d+)?)\s+(?!AED\b|USD\b|EUR\b|GBP\b|INR\b|days?\b|weeks?\b|hours?\b)(.+)/i);
    return Boolean(quantified && hasProductEvidence(quantified[2]));
  });
}
