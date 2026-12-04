import { expandAbbreviations } from "../catalog/normalize";
import { db } from "../db";
import { parseJson } from "../json";

function descriptionKey(value: string): string {
  return value.trim().toLowerCase();
}

function specificationWords(value: string): string {
  // Keep numbers, part-number punctuation, units and qualifiers. An owner can
  // approve equivalent wording, but a correction adding a spec isn't an alias
  // for a new, unspecified line.
  return expandAbbreviations(value.trim()).toLowerCase().split(/\s+/).sort().join(" ");
}

/** Use explicitly verified aliases for discovery without changing the enquiry. */
export async function productDiscoveryDescription(description: string): Promise<string> {
  const key = descriptionKey(description);
  const records = await db.knowledgeRecord.findMany({
    where: { kind: "PRODUCT_ALIAS", status: "VERIFIED", subjectKey: key, supersededById: null },
    select: { valueJson: true, originalValueJson: true },
    take: 20,
  }).catch(() => []);
  if (!records.length || records.length === 20) return description;

  const words = specificationWords(description);
  const targets = new Set<string>();
  for (const record of records) {
    const alias = parseJson<{ from?: string; to?: string } | null>(record.valueJson, null);
    const original = parseJson<{ from?: string } | null>(record.originalValueJson, null);
    if (typeof alias?.from !== "string" || typeof alias.to !== "string" ||
        typeof original?.from !== "string" || descriptionKey(alias.from) !== key ||
        descriptionKey(original.from) !== key) continue;
    if (specificationWords(alias.to) !== words) return description;
    targets.add(alias.to.trim());
  }
  return targets.size === 1 ? [...targets][0] : description;
}
