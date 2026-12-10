import { z } from "zod";

import { completeForCapability } from "./gateway";
import { aiStatus } from "./provider";

/**
 * Conservative LLM attribute completion for industrial line items.
 *
 * The model may only fill an attribute when the source description contains
 * explicit wording that supports it. Output is validated and filtered here; the
 * caller decides whether to apply it. Nothing in this module writes to the
 * database or authorizes sourcing.
 */

export type AttributeInferenceInput = {
  index: number;
  description: string;
  category: string | null;
  missingFields: string[];
  knownAttributes: Record<string, string>;
  sourceText?: string | null;
};

export const AttributeInferenceSchema = z.object({
  items: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      attributes: z.array(
        z.object({
          key: z.string().min(1),
          value: z.string().min(1).max(200),
          evidenceQuote: z.string().min(1).max(500),
          confidence: z.number().min(0).max(1),
        }),
      ),
    }),
  ),
});

export type AttributeInferenceResult = z.infer<typeof AttributeInferenceSchema>;

const LABEL_TO_KEY: Record<string, string> = {
  "flange type": "flangeType",
  "fitting type": "fittingType",
  "connection type": "connection",
  "end connection": "endConnection",
  "valve type": "valveType",
  "operation type": "operation",
  "outside diameter": "outsideDiameter",
  "wall thickness": "wallThickness",
  "end preparation": "endPreparation",
  standard: "standard",
  schedule: "schedule",
  material: "material",
  grade: "grade",
  size: "size",
  "nominal size": "nominalSize",
  "pressure class": "pressureClass",
  "pressure rating": "pressureRating",
};

export function attributeKeyForMissingLabel(label: string): string | null {
  return LABEL_TO_KEY[label.trim().toLowerCase()] ?? null;
}

/** Rejects model output that is not directly supported by the source wording. */
export function filterSupportedInferences(
  input: AttributeInferenceInput,
  result: AttributeInferenceResult,
): Array<{ key: string; value: string; evidenceQuote: string; confidence: number }> {
  const allowedKeys = new Set(
    input.missingFields.map((label) => attributeKeyForMissingLabel(label)).filter((key): key is string => Boolean(key)),
  );
  const source = `${input.description} ${input.sourceText ?? ""}`.toLowerCase().replace(/\s+/g, " ");
  const entry = result.items.find((item) => item.index === input.index);
  if (!entry) return [];
  return entry.attributes.filter((attribute) => {
    if (!allowedKeys.has(attribute.key)) return false;
    if (attribute.confidence < 0.8) return false;
    const quote = attribute.evidenceQuote.toLowerCase().replace(/\s+/g, " ").trim();
    if (quote.length < 2) return false;
    return source.includes(quote);
  });
}

export async function inferMissingAttributes(
  inputs: AttributeInferenceInput[],
  options: { jobType?: string; enquiryId?: string | null } = {},
): Promise<{ ok: true; data: AttributeInferenceResult } | { ok: false; error: string; notConfigured?: boolean }> {
  const pending = inputs.filter((input) => input.missingFields.length > 0);
  if (pending.length === 0) return { ok: true, data: { items: [] } };
  if (!aiStatus().configured) {
    return { ok: false, notConfigured: true, error: "AI is not configured." };
  }

  const system = [
    "You are a procurement engineer filling only genuinely missing attributes.",
    "Use the line description and source text exactly as written.",
    "Never invent a value. If the wording does not state or unambiguously abbreviate it, omit the attribute.",
    "Engineering abbreviations are acceptable only when unambiguous: WN = weld neck, BLD = blind, SW = socket weld, BE = bevelled end, PE = plain end, SMLS = seamless, VLV-GATE = gate valve, EL-90 = 90-degree elbow.",
    "Return JSON only. Do not include chain-of-thought.",
  ].join(" ");

  const user = JSON.stringify({
    instruction:
      "For each item, fill only missing fields. Provide the exact supporting quote from the description/source text and a confidence from 0 to 1.",
    items: pending.map((input) => ({
      index: input.index,
      description: input.description,
      category: input.category,
      missingFields: input.missingFields,
      knownAttributes: input.knownAttributes,
      sourceText: (input.sourceText ?? "").slice(0, 2000),
    })),
  });

  const result = await completeForCapability(
    "routine",
    {
      system,
      user,
      maxTokens: 2000,
      temperature: 0,
      jobType: options.jobType ?? "attributes.inference",
      enquiryId: options.enquiryId ?? null,
    },
    AttributeInferenceSchema,
  );

  if (!result.ok) return { ok: false, error: result.error, notConfigured: result.notConfigured };
  return { ok: true, data: result.data };
}