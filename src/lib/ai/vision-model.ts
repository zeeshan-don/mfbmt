import { env } from "../env";

/** Use the deployment's text model for images when it has no vision override. */
export function selectVisionModel(): string {
  return env.AI_VISION_MODEL.trim() || env.AI_MODEL;
}

/** Diagnostics helper: what vision model would actually be used right now. */
export function reportedVisionModel(): { model: string; source: "preview" | "configured" | "fallback" } {
  if (env.VERCEL_ENV === "preview" && env.AI_VISION_MODEL.trim()) {
    return { model: env.AI_VISION_MODEL.trim(), source: "preview" };
  }
  if (env.AI_VISION_MODEL.trim()) {
    return { model: env.AI_VISION_MODEL.trim(), source: "configured" };
  }
  return { model: env.AI_MODEL, source: "fallback" };
}

