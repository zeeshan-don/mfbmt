import { normalizeGrade, normalizeMaterial, normalizeSize } from "../catalog/normalize";
import { a333Grade, a350Grade, a351CastGrade, compareSupplierSpecificationRoles, flangeNominalSizeEvidence, gateValveNominalSizeMatches, a333PipeNominalSizeMatches, normalizeA352Grade, normalizeIndustrialSearchEvidence } from "../sourcing/queries";

/** Extra web gate: unlike a tenant-vetted product or written quote, silence in a
 * public listing cannot corroborate a required specification. */
export function missingPublicCapability(item: {
  description: string; material?: string | null; grade?: string | null;
  size?: string | null; standard?: string | null; schedule?: string | null;
}, structured: { material?: string | null; grade?: string | null; size?: string | null; standard?: string | null }, observed: string): string | null {
  const token = (s: string) => " " + normalizeIndustrialSearchEvidence(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
  const document = token(observed);
  const states = (required?: string | null) => Boolean(required?.trim() && document.includes(token(required)));
  const needs = (value: string | null | undefined, label:string, equivalent = false) =>
    value?.trim() && !states(value) && !equivalent ? label : null;
  const roles = compareSupplierSpecificationRoles(
    { material:item.material ?? null, grade:item.grade ?? null, standard:item.standard ?? null },
    structured, observed,
  );
  const normalGrade = (s?: string | null) => normalizeGrade(s ?? "")?.replace(/[^A-Z0-9]/gi,"").toUpperCase();
  const size = item.size, otherSize=structured.size;
  const sizeConfirmed = !!(size && otherSize && (normalizeSize(size) === normalizeSize(otherSize) ||
    flangeNominalSizeEvidence(item.description,size,otherSize,observed) === "EXACT" ||
    gateValveNominalSizeMatches(item.description,size,otherSize) || a333PipeNominalSizeMatches(item.description,item.material,size,otherSize,item.standard)));
  // These material grades already passed the stricter, family-specific matcher.
  const specializedGrade = Boolean(a350Grade(item.grade) || a333Grade(item.grade) || a351CastGrade(item.grade) ||
    a350Grade(item.material) || a333Grade(item.material) || a351CastGrade(item.material) ||
    (/A[\s-]*352/i.test(item.material ?? "") && normalizeA352Grade(item.grade)));
  const missing = [
    needs(item.material,"material",roles.materialEvidenceConfirmed ||
      !!(structured.material && normalizeMaterial(item.material)===normalizeMaterial(structured.material))),
    needs(item.grade,"grade",specializedGrade || !!(structured.grade && normalGrade(item.grade)===normalGrade(structured.grade))),
    size && !sizeConfirmed && !(/(?:^[DNPS]{2,3}\s*\d|\d\s*(?:mm|in(?:ch(?:es)?)?\b)|\d[″"])/i.test(size) && states(size)) ? "nominal size" : null,
    needs(item.standard,"dimensional or design standard",
      !!(structured.standard && token(item.standard ?? "")===token(structured.standard))),
    needs(item.schedule,"schedule",states("schedule " + (item.schedule ?? "").replace(/^(?:sch(?:edule)?)[ .-]*/i,"")) ||
      states("sch " + (item.schedule ?? "").replace(/^(?:sch(?:edule)?)[ .-]*/i,""))),
  ].filter(Boolean);
  for (const required of item.description.matchAll(/\b(?:\d{2}[-\s]*)?SAMSS[-\s]*\d{3}\b|\bMR[-\s]*0?(?:175|103)\b|\b(?:API\s+)?TRIM\s*(?:NO\.?\s*)?\d+\b/gi)) {
    const compact = required[0].toLowerCase().replace(/[^a-z0-9]/g,"").replace(/^api/,"").replace(/^trimno/,"trim");
    const inPage = [...observed.matchAll(/\b(?:\d{2}[-\s]*)?SAMSS[-\s]*\d{3}\b|\bMR[-\s]*0?(?:175|103)\b|\b(?:API\s+)?TRIM\s*(?:NO\.?\s*)?\d+\b/gi)]
      .some(entry => entry[0].toLowerCase().replace(/[^a-z0-9]/g,"").replace(/^api/,"").replace(/^trimno/,"trim")===compact);
    if (!inPage) missing.push(required[0]);
  }
  if (/\bNACE\b/i.test(item.description) && !/\bNACE\b|\bMR[-\s]*0?(?:175|103)\b/i.test(observed))
    missing.push("NACE compliance");
  return missing.length ? "Catalogue lead; confirm requested " + [...new Set(missing)].join(", ") + " before outreach." : null;
}
