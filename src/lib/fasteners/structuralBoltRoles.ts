/**
 * Bind a structural bolt's stated product designation to the bolt—not to the
 * material, property class, nut or washer. This reads source roles only; it
 * neither decides equivalence nor supplies a default steel, grade or coating.
 */
const BOLT_DESIGNATION = /\b(?:ASTM[\s-]*)?A325M?(?![A-Z0-9])/gi;
const PROPERTY_CLASS = /^(?:4\.6|4\.8|5\.6|5\.8|6\.8|8\.8|9\.8|10\.9|12\.9)$/;
const STANDARD_IN_WRONG_ROLE = /(?:^|[^A-Z0-9])(?:ASTM[\s-]*)?(?:A325M?|A153M?|A563M?|F436M?)(?![A-Z0-9])/i;
const COMPONENT_LABEL = /\b(?:nuts?|washers?)(?:\s+(?:material|standard|specification|quantity))?\s*[:=-]/i;

export function structuralBoltRoleValue(value: string | null | undefined): string | null {
  return value && !STANDARD_IN_WRONG_ROLE.test(value) ? value : null;
}

function one(values: string[]): string | null {
  const unique = new Map(values.map(v => [v.toUpperCase(), v]));
  return unique.size === 1 ? [...unique.values()][0] : null;
}

export function structuralBoltSourceRoles(description: string, rowNote: string | null): {
  primaryText: string;
  material: string | null;
  grade: string | null;
  standard: string | null;
  otherSpecs: Record<string, string>;
  review: string | null;
} | null {
  // Prove the bolt role from the actual item heading. A standalone nut or
  // washer that says it fits an A325 bolt must not become a structural bolt.
  const primary = description.split(COMPONENT_LABEL, 1)[0];
  if (!/^\s*(?:(?:structural|heavy(?:[\s-]+hex)?|hex(?:agon)?)[\s-]+)?(?:bolts?\b|blt\s+ass(?:y|embly)\b)/i.test(primary)) return null;
  const lines = [description, ...(rowNote ?? "").split(/\r?\n/)];
  const boltClauses = [primary];
  const nutStated: string[] = [];
  const washerStated: string[] = [];
  const materials: string[] = [];
  const statedGrades: string[] = [];
  const coatingStandards: string[] = [];
  let role: "BOLT" | "COMPANION" = "BOLT";
  for (const line of lines) {
    for (const clause of line.split(/\s*[,;]\s*/)) {
      if (/^\s*(?:nut|washer)s?\s+(?:details?|quantity|material|specification)\s*[:=-]/i.test(clause)) role = "COMPANION";
      if (/^\s*bolts?\s*(?:details?|material|specification)?\s*[:=-]/i.test(clause)) role = "BOLT";
      const nut = clause.match(/^\s*nuts?(?:\s+(?:material|standard|specification))?\s*[:=-]\s*(.+)$/i);
      const washer = clause.match(/^\s*washers?(?:\s+(?:material|standard|specification))?\s*[:=-]\s*(.+)$/i);
      if (nut) {
        if (/\b(?:ASTM[\s-]*)?A563M?(?![A-Z0-9])/i.test(nut[1])) nutStated.push(nut[1].trim());
        continue;
      }
      if (washer) {
        if (/\b(?:ASTM[\s-]*)?F436M?(?![A-Z0-9])/i.test(washer[1])) washerStated.push(washer[1].trim());
        continue;
      }
      if (role === "COMPANION") continue;
      if (/^\s*(?:bolts?\s*[:=-]\s*|material\s+specification\s*:\s*)/i.test(clause)) boltClauses.push(clause);
      const material = clause.match(/^\s*(?:bolt\s+)?material\s*:\s*(.+)$/i)?.[1]?.trim();
      if (material && structuralBoltRoleValue(material)) materials.push(material);
      const grade = clause.match(/^\s*(?:bolt\s+|material\s+)?(?:grade|property\s+class)\s*:\s*(\d+\.\d+)\s*$/i)?.[1];
      if (grade && PROPERTY_CLASS.test(grade)) statedGrades.push(grade);
    }
  }
  const standards = new Map<string, string>();
  const competingStandards = new Map<string, string>();
  for (const clause of boltClauses) {
    if (/\b(?:compatible|replacement|alternative|equivalent|instead|not|or)\b/i.test(clause)) continue;
    for (const match of clause.matchAll(BOLT_DESIGNATION)) {
      // An unprefixed token in "ASTM F3125 Grade A325" is a qualified
      // grade token, not our narrowly bound standalone product designation.
      const bareAtExplicitLabel = /^\s*(?:bolts?\s*[:=-]|material\s+specification\s*:)\s*$/i.test(clause.slice(0, match.index));
      if (!/^ASTM/i.test(match[0]) && !bareAtExplicitLabel) continue;
      const key = match[0].match(/A325M?/i)![0].toUpperCase();
      if (!standards.has(key) || !/\bASTM/i.test(standards.get(key)!)) standards.set(key, match[0]);
      const trailing = clause.slice(match.index + match[0].length);
      const grade = trailing.match(/^\s*-\s*(\d+\.\d+)(?=\s|[,;]|$)/)?.[1];
      if (grade && PROPERTY_CLASS.test(grade)) statedGrades.push(grade);
      const coating = trailing.match(/^\s*\/\s*((?:ASTM[\s-]*)?A153M?)(?![A-Z0-9])/i)?.[1];
      if (coating) coatingStandards.push(coating);
      const alternate = trailing.match(/^\s*\/\s*((?:ASTM[\s-]*)?[A-Z]\d{2,5}M?)(?![A-Z0-9])/i)?.[1];
      if (alternate && !coating && alternate.replace(/^ASTM[\s-]*/i, "").toUpperCase() !== key) {
        competingStandards.set(alternate.replace(/[\s-]/g, "").toUpperCase(), alternate);
      }
    }
  }
  if (!standards.size) return null;
  for (const clause of boltClauses) {
    for (const m of clause.matchAll(/\b(?:ASTM[\s-]*[A-Z]\d{2,5}M?|(?:DIN|ISO)\s+\d{2,5})(?![A-Z0-9])/gi)) {
      if (/^ASTM[\s-]*(?:A325M?|A153M?)$/i.test(m[0])) continue;
      competingStandards.set(m[0].replace(/[\s-]/g, "").toUpperCase(), m[0]);
    }
  }
  const originalStandard = standards.size === 1 && !competingStandards.size ? [...standards.values()][0] : null;
  const standard = originalStandard?.replace(/^ASTM[\s-]*/i, "ASTM ").toUpperCase() ?? null;
  const grade = one(statedGrades);
  const material = one(materials);
  const coating = one(coatingStandards);
  const nut = one(nutStated);
  const washer = one(washerStated);
  const assembly = !!(nutStated.length || washerStated.length || /\b(?:assy|assembly)\b|\b\d+[NW]\s*\+\s*\d+[NW]\b/i.test(primary));
  const competing = competingStandards.size > 0 || standards.size > 1 || new Set(statedGrades).size > 1 || !!(materials.length && !material);
  return {
    // Strip only the bound design designation and its companion coating/class
    // tokens. Retain all other original fields; return the untouched item text
    // alongside normalized data so an audit never loses requirement wording.
    primaryText: primary.replace(/\b(?:ASTM[\s-]*)?A325M?(?![A-Z0-9])(?:\s*(?:\/\s*(?:ASTM[\s-]*)?A153M?|-\s*\d+\.\d+))?/gi, " "),
    material,
    grade,
    standard,
    otherSpecs: {
      boltStandard: [...standards.values(), ...competingStandards.values()].join(" / "),
      ...(materials.length ? { boltMaterial: material ?? materials.join(" / ") } : {}),
      ...(statedGrades.length ? { boltPropertyClass: [...new Set(statedGrades)].join(" / ") } : {}),
      ...(nutStated.length ? { nutDesignation: nut ?? nutStated.join(" / ") } : {}),
      ...(washerStated.length ? { washerDesignation: washer ?? washerStated.join(" / ") } : {}),
      ...(coatingStandards.length ? { assemblyCoatingStandard: coating ?? coatingStandards.join(" / ") } : {}),
    },
    review: competing
      ? "The structural bolt has multiple stated design, property-class or material values. Preserve the buyer's wording; do not select a value automatically."
      : assembly
        ? "Verify this bolt as an assembly, including each stated nut/washer or coating designation, before supplier outreach."
        : null,
  };
}
