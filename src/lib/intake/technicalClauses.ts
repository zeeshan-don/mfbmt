import type { SourceDocument } from "../ai/extract";

export type ClauseCandidate = {
  documentId: string;
  filename: string;
  documentNumber: string | null;
  revision: string | null;
  page: number;
  section: string | null;
  tableId?: string;
  tableRow?: number;
  excerpt: string;
  status: "APPLICABILITY_UNVERIFIED";
};

const valveSubtype = /\b(?:ball|gate|check|globe|plug|butterfly|needle|control|relief|diaphragm|knife gate)\b/gi;
const normative = /\b(?:shall|must|required|requirements?|acceptance criteria|design standards?|inspection|pressure testing)\b/i;
const sectionHeading = /^(?:\d+(?:\.\d+)*\s+|APPENDIX\s+\d+\s*[-–:]?\s+)[A-Z][A-Z /,&()\d-]{3,}$/;
const exampleSection = /\b(?:appendix\s+\d+.*sample|example|for reference only)\b/i;

export function indexTechnicalClauses(documents: SourceDocument[]) {
  return documents.flatMap((doc) => {
    const metadata = (key: string) => typeof doc.metadata?.[key] === "string" ? String(doc.metadata[key]) : null;
    const origin = { documentId: doc.id ?? doc.filename, filename: doc.filename,
      documentNumber: metadata("documentNumber"), revision: metadata("revision"), status: "APPLICABILITY_UNVERIFIED" as const };
    const clauses: ClauseCandidate[] = [];
    let section: string | null = null;
    for (const page of doc.pages ?? []) {
      if (page.ocr) continue;
      for (const block of page.text.split(/\n\s*\n/)) {
        const lines = block.trim().split("\n").map((line) => line.trim()).filter(Boolean);
        const heading = lines.find((line) => sectionHeading.test(line));
        if (heading) section = heading;
        if (section && exampleSection.test(section)) continue;
        const excerpt = lines.join(" ");
        if (excerpt.length >= 35 && normative.test(excerpt) && !exampleSection.test(excerpt)) {
          clauses.push({ ...origin, page: page.page, section, excerpt: excerpt.slice(0, 750) });
        }
      }
    }
    for (const table of doc.tables ?? []) {
      if (!table.pdf || !table.page || table.confidence !== "HIGH" || exampleSection.test(table.pdf.section ?? "")) continue;
      for (const row of table.rows) {
        const excerpt = row.cells.map((cell, index) => cell.trim() ?
          `${table.header[index] || `Column ${index + 1}`}: ${cell.trim()}` : "").filter(Boolean).join(" | ");
        if (excerpt) clauses.push({ ...origin, page: table.page, section: table.pdf.section ?? null,
          tableId: table.id, tableRow: row.rowNumber, excerpt: excerpt.slice(0, 750) });
      }
    }
    return clauses;
  });
}

export function rankTechnicalClauses(description: string, category: string | null, clauses: ClauseCandidate[]) {
  if (category !== "Valves") return [];
  const types = [...new Set(description.toLowerCase().match(valveSubtype) ?? [])];
  if (!types.length) return [];
  return clauses.flatMap((clause) => {
    const headingTypes: string[] = (clause.section ?? "").toLowerCase().match(valveSubtype) ?? [];
    const excerptTypes: string[] = clause.excerpt.toLowerCase().match(valveSubtype) ?? [];
    const matches = types.filter((type) => headingTypes.includes(type) || excerptTypes.includes(type));
    if (!matches.length) return [];
    const score = matches.length + Number(Boolean(clause.tableId)) + Number(normative.test(clause.excerpt));
    return [{ clause, score }];
  }).sort((left, right) => right.score - left.score)
    .slice(0, 5).map(({ clause }) => clause);
}
