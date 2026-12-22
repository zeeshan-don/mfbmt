import {matchBoundRodListing} from "../sourcing/metricRodEvidence";
import { normalizeGrade, normalizeMaterial, normalizeSize } from "../catalog/normalize";
import { a333Grade, a350Grade, a351CastGrade, compareSupplierSpecificationRoles, flangeNominalSizeEvidence, gateValveNominalSizeMatches, a333PipeNominalSizeMatches, normalizeA352Grade, normalizeIndustrialSearchEvidence } from "../sourcing/queries";

/** A literal M-size can be a fastener diameter, but a model number, a broad
 * size list and a nearby product are not proof that a listing stocks the row. */
function exactPublicMetricFastenerDiameter(description:string,size:string,observed:string): boolean {
  const diameter=/^M\s*(\d{1,3}(?:\.\d+)?)$/i.exec(size.trim());
  if (!diameter || +diameter[1]<=0 || +diameter[1]>150 ||
      !/\b(?:bolts?|nuts?|washers?|screws?|studs?|threaded\s+(?:rods?|bars?))\b/i.test(description)) return false;
  const exactSizes=(v:string)=>new Set([...v.matchAll(/\bM\s*(\d{1,3}(?:\.\d+)?)(?=$|[\s,;:/()\-]|\.(?!\d)|[x×]\s*\d)/gi)].map(m=>+m[1]));
  const expected=+diameter[1], sourceSizes=exactSizes(description), publicSizes=exactSizes(observed);
  if (sourceSizes.size!==1 || !sourceSizes.has(expected) || publicSizes.size!==1 || !publicSizes.has(expected)) return false;
  const phrase=(v:string)=>" "+v.toLowerCase().replace(/[^a-z0-9]+/g," ").trim()+" ";
  const product=phrase(description);
  return observed.split(/\r?\n/).some(line =>
    !/\b(?:not|except|obsolete|alternatives?|replaces?|substitutes?|compatible|suitable\s+for|designed\s+for|works?\s+with|for\s+use\s+with|accessor(?:y|ies)\s+for|(?:(?:spare|replacement)\s+parts?|replacement)\s+for|unavailable|models?|ref(?:erence)?\s*(?:no\.?|#)|part\s*(?:no\.?|#))\b/i.test(line) &&
    phrase(line).includes(product) && exactSizes(line).has(expected));
}

// "316L SS" and "SS316L" are two spellings of the same stated material,
// not a substitute for one another's grades. A bare number is not evidence.
function exactlyStatedStainlessGrade(required: string | null | undefined, observed: string): boolean {
  const wanted = /^SS(304L?|316L?)$/i.exec(required?.trim()??"")?.[1]?.toUpperCase();
  if (!wanted) return false;
  const grades = new Set([...observed.matchAll(/\b(?:(304L?|316L?)\s+(?:SS|stainless\s+steel)|(?:SS|stainless\s+steel)\s*-?\s*(304L?|316L?))\b/gi)]
    .map(match => (match[1]??match[2]).toUpperCase()));
  return grades.size===1 && grades.has(wanted);
}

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
    needs(item.material,"material",roles.materialEvidenceConfirmed || exactlyStatedStainlessGrade(item.material, observed) ||
      !!(structured.material && normalizeMaterial(item.material)===normalizeMaterial(structured.material))),
    needs(item.grade,"grade",specializedGrade || !!(structured.grade && normalGrade(item.grade)===normalGrade(structured.grade))),
    size && !sizeConfirmed && !exactPublicMetricFastenerDiameter(item.description,size,observed) && !matchBoundRodListing(item.description,size,observed) && !(/(?:^[DNPS]{2,3}\s*\d|\d\s*(?:mm|in(?:ch(?:es)?)?\b)|\d[″"])/i.test(size) && states(size)) ? "nominal size" : null,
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
