import { z } from "zod";
import { completeForCapability } from "../ai/gateway";
import { DATA_ONLY_RULE } from "../ai/provider";

export const RFQ_OPTIONAL_QUESTIONS = [
  "MILL_CERTIFICATE",
  "COUNTRY_OF_ORIGIN",
  "TECHNICAL_DATASHEET",
  "ALTERNATIVE_OFFER",
  "PARTIAL_SUPPLY",
] as const;

const OptionalQuestionSchema = z.enum(RFQ_OPTIONAL_QUESTIONS);
export type RfqOptionalQuestion = z.infer<typeof OptionalQuestionSchema>;

export type RfqPresentationSignals = {
  lineCount: number;
  change: "INITIAL" | "AMENDMENT" | "REMOVALS_ONLY";
  hasDeliveryDate: boolean;
  hasDeliveryLocation: boolean;
  hasCurrency: boolean;
  relevantQuestions?: readonly RfqOptionalQuestion[];
};

const SignalSchema = z.object({
  lineCount: z.number().int().min(0).max(5_000),
  change: z.enum(["INITIAL", "AMENDMENT", "REMOVALS_ONLY"]),
  hasDeliveryDate: z.boolean(),
  hasDeliveryLocation: z.boolean(),
  hasCurrency: z.boolean(),
  relevantQuestions: z.array(OptionalQuestionSchema).max(RFQ_OPTIONAL_QUESTIONS.length).optional(),
}).strict();

const PresentationSchema = z.object({
  subjectEmphasis: z.enum(["STANDARD", "DELIVERY", "LINE_COUNT"]),
  introduction: z.enum(["DIRECT", "FORMAL", "DELIVERY_FOCUSED"]),
  optionalQuestions: z.array(OptionalQuestionSchema).max(2)
    .refine((questions) => new Set(questions).size === questions.length, "Do not repeat questions."),
}).strict();
export type RfqPresentation = z.infer<typeof PresentationSchema>;

const RFQ_PRESENTATION_TIMEOUT_MS = 1_500;

/**
 * AI chooses presentation only, before an outreach transaction. The caller
 * renders business facts and standard questions from the original records.
 */
export async function chooseRfqPresentation(signal: RfqPresentationSignals): Promise<RfqPresentation | null> {
  const parsed = SignalSchema.safeParse(signal);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (data.change !== "REMOVALS_ONLY" && data.lineCount === 0) return null;
  const allowedQuestions = data.change === "REMOVALS_ONLY" ? [] : [...new Set(data.relevantQuestions ?? [])];
  const canEmphasizeDelivery = data.hasDeliveryDate || data.hasDeliveryLocation;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, RFQ_PRESENTATION_TIMEOUT_MS);
    });
    const result = await Promise.race([
      completeForCapability("routine", {
        system: [
          "Choose a concise presentation for an industrial supplier request for quotation.",
          "Use only the enumerated JSON values. Do not write any prose, commercial terms, technical facts or promises.",
          "Use DELIVERY and DELIVERY_FOCUSED only if a delivery date or location is known.",
          "Choose up to two genuinely helpful optionalQuestions only from relevantQuestions, or use an empty list.",
          "For removal-only notices, do not emphasize a line count or request optional information.",
          "Respond only with JSON keys subjectEmphasis, introduction and optionalQuestions.",
          "subjectEmphasis: STANDARD, DELIVERY, LINE_COUNT. introduction: DIRECT, FORMAL, DELIVERY_FOCUSED.",
          DATA_ONLY_RULE,
        ].join(" "),
        user: JSON.stringify({ ...data, relevantQuestions: allowedQuestions }),
        maxTokens: 120,
        timeoutMs: RFQ_PRESENTATION_TIMEOUT_MS,
        signal: controller.signal,
        jobType: "supplier_rfq.presentation",
      }, PresentationSchema),
      deadline,
    ]);
    if (!result?.ok || controller.signal.aborted) return null;
    // Recheck even if an injected or future provider bypasses schema parsing.
    const checked = PresentationSchema.safeParse(result.data);
    if (!checked.success) return null;
    const output = checked.data;
    if ((!canEmphasizeDelivery && (output.subjectEmphasis === "DELIVERY" || output.introduction === "DELIVERY_FOCUSED")) ||
        (data.change === "REMOVALS_ONLY" && output.subjectEmphasis === "LINE_COUNT") ||
        output.optionalQuestions.some((question) => !allowedQuestions.includes(question))) return null;
    return output;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

