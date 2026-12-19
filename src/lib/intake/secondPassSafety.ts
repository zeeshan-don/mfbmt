import type { ItemDraft } from "../ai/extract";

const normalized = (value: unknown): string =>
  typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase() : "";

function identity(item: ItemDraft): string {
  const ref = normalized(item.sourceEvidence?.rowRef ?? item.sourceRef);
  const description = normalized(item.sourceEvidence?.originalDescription ?? item.description);
  return ref && description ? JSON.stringify([ref, description]) : "";
}

function indexBySource(items: readonly ItemDraft[]): Map<string, ItemDraft> | null {
  const result = new Map<string, ItemDraft>();
  for (const item of items) {
    const key = identity(item);
    if (!key || result.has(key)) return null;
    result.set(key, item);
  }
  return result;
}

/** An AI retry may fill a blank, but cannot silently lose or rewrite known demand. */
export function preservesFirstPassRows(original: readonly ItemDraft[], retry: readonly ItemDraft[]): boolean {
  if (!original.length || original.length !== retry.length) return false;
  const first = indexBySource(original);
  const next = indexBySource(retry);
  if (!first || !next || first.size !== next.size) return false;
  for (const [key, before] of first) {
    const after = next.get(key);
    if (!after) return false;
    if (before.quantity != null && before.quantity !== after.quantity) return false;
    for (const field of ["unit", "size", "material", "grade", "pressureRating", "schedule", "standard", "brand"] as const) {
      const prior = normalized(before[field]);
      if (prior && prior !== normalized(after[field])) return false;
    }
    const beforeSpec = before.industrialSpec;
    if (beforeSpec) {
      if (beforeSpec.category !== after.industrialSpec?.category) return false;
      for (const [field, value] of Object.entries(beforeSpec.attributes)) {
        const prior = normalized(value);
        if (prior && prior !== normalized(after.industrialSpec.attributes[field])) return false;
      }
    }
  }
  return true;
}
