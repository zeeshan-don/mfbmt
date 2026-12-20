/** Supplier output is built from the typed current row, never from copied
 * appendix text. Approximate maximum pressure stays source-side. */
export type GasketRfqRequirements = {
  product: { seriesLabel: string; npsInLiteral: string; dnLiteral: string; pressureClassExact: string; facing: "RF" | "FF" | "RTJ";
    pressureMaxAsWritten: string | null };
  ringDimensions: { idIn: string; odIn: string; thicknessIn: string };
  construction: { windingStrip: { shapeLiteral: string; materialLiteral: string }; fillerLiteral: string;
    innerRingDesignation: "IR"; outerCenteringRingDesignation: "SG/IR"; standardLiteral: string };
};

export type GasketRfqMember = { enquiryItemId: string; rowBindingSha256: string; evidenceId: string; evidenceFingerprintSha256: string };
export type GasketRfqSnapshot = {
  lineNo: number;
  specificationSha256: string;
  specification: string;
  members: GasketRfqMember[];
};
const label = "Verified gasket specification: ";
const digest = /^[a-f0-9]{64}$/;

export function formatGasketRfqSpecification(spec: GasketRfqRequirements): string | null {
  const p = spec.product, d = spec.ringDimensions, c = spec.construction;
  const fields = [
    ["Series", p.seriesLabel], ["NPS (in)", p.npsInLiteral], ["DN", p.dnLiteral],
    ["Pressure class", p.pressureClassExact], ["Facing", p.facing],
    ["Ring ID (in)", d.idIn], ["Ring OD (in)", d.odIn], ["Ring thickness (in)", d.thicknessIn],
    ["Winding strip shape", c.windingStrip.shapeLiteral], ["Winding strip material", c.windingStrip.materialLiteral],
    ["Filler", c.fillerLiteral], ["Inner ring designation", c.innerRingDesignation],
    ["Outer centering ring designation", c.outerCenteringRingDesignation], ["Standard", c.standardLiteral],
  ];
  if (fields.some(([,value]) => typeof value !== "string" || value !== value.trim() || !value.length ||
      value.length > 96 || /[\u0000-\u001f\u007f<>&"'|;]/u.test(value))) return null;
  return label + fields.map(([field,value]) => field + ": " + value).join("; ");
}

export function readGasketRfqSnapshots(value: unknown): GasketRfqSnapshot[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const lines = new Set<number>(), items = new Set<string>();
  for (const row of value) {
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.lineNo) || row.lineNo < 1 || lines.has(row.lineNo) ||
        typeof row.specification !== "string" || !row.specification.startsWith(label) || !digest.test(row.specificationSha256) ||
        !Array.isArray(row.members) || !row.members.length) return null;
    lines.add(row.lineNo);
    for (const member of row.members) {
      if (!member || typeof member.enquiryItemId !== "string" || !member.enquiryItemId || items.has(member.enquiryItemId) ||
          typeof member.evidenceId !== "string" || !member.evidenceId || !digest.test(member.rowBindingSha256) || !digest.test(member.evidenceFingerprintSha256)) return null;
      items.add(member.enquiryItemId);
    }
  }
  return value as GasketRfqSnapshot[];
}

export function withGasketRfqSpecification(description: string, snapshot?: GasketRfqSnapshot): string {
  return snapshot ? description + " (" + snapshot.specification + ")" : description;
}

export function gasketRfqPayloadMatches(
  body: string, html: string | null, mode: "legacy" | "company", snapshots: readonly GasketRfqSnapshot[],
): boolean {
  const occurrences = (value: string, needle: string) => value.split(needle).length - 1;
  if (occurrences(body, label) !== snapshots.length || (html !== null && occurrences(html, label) !== snapshots.length) ||
      (html === null && snapshots.length > 0)) return false;
  if (!snapshots.length) return true;
  const bodyRows = body.split(/\r?\n/);
  const htmlRows = [...html!.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/gi)].map(row => row[0]);
  return snapshots.every(({lineNo,specification}) => {
    const prefix = mode === "legacy" ? "Line " + lineNo + " | " : lineNo + " | ";
    const lines = bodyRows.filter(row => row.startsWith(prefix));
    const cells = htmlRows.filter(row => new RegExp("^<tr(?:\\s[^>]*)?>\\s*<td(?:\\s[^>]*)?>\\s*" + lineNo + "\\s*</td>", "i").test(row));
    return lines.length === 1 && cells.length === 1 &&
      lines[0].split(" | ").some(cell => cell.endsWith("(" + specification + ")")) &&
      cells[0].includes("(" + specification + ")</td>");
  });
}
