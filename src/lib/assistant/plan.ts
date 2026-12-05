import { z } from "zod";

/** The planner output. It is the only shape the LLM may return. */
export const assistantPlanSchema = z.object({
  message: z.string().max(8000).nullable().default(null),
  actions: z
    .array(
      z.object({
        tool: z.string().min(1).max(80),
        args: z.record(z.unknown()).default({}),
      }),
    )
    .max(6)
    .default([]),
  done: z.boolean().default(false),
});

export type AssistantPlan = z.infer<typeof assistantPlanSchema>;
