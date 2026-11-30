import { deflateSync } from "node:zlib";
import { z } from "zod";
import { env } from "../env";
import { aiStatus, completeJson } from "../ai/provider";

/**
 * Honest AI capability diagnostics.
 *
 * A successful text completion does not prove that the configured model can read
 * an image. These checks test the two capabilities separately with a small,
 * synthetic fixture: no customer document, no attachment and nothing personal is
 * ever sent during a diagnostic.
 */

const TEXT_PROBE = z.object({ ok: z.literal(true), capability: z.literal("text") });
const VISION_PROBE = z.object({ colour: z.enum(["red", "green", "blue"]) });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/**
 * A solid red square, encoded deterministically without an image dependency.
 * A model that receives the image can only answer "red" if the visual content
 * actually arrived; a text-only model cannot guess it from the prompt.
 */
export function syntheticColourPng(size = 24): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  const row = Buffer.alloc(1 + size * 3);
  row[0] = 0; // filter: none
  for (let x = 0; x < size; x += 1) {
    row[1 + x * 3] = 220;
    row[2 + x * 3] = 30;
    row[3 + x * 3] = 40;
  }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function syntheticColourDataUrl(): string {
  return `data:image/png;base64,${syntheticColourPng().toString("base64")}`;
}

export type AiCapabilityDiagnostic = {
  configured: boolean;
  text: { ok: boolean; model: string; detail: string };
  vision: {
    attempted: boolean;
    ok: boolean;
    model: string;
    /** True when AI_VISION_MODEL is set; otherwise AI_MODEL is used for vision. */
    dedicated: boolean;
    detail: string;
  };
  status: "CONNECTED" | "NEEDS_ATTENTION" | "NOT_CONFIGURED";
  detail: string;
};

export async function runAiCapabilityDiagnostic(): Promise<AiCapabilityDiagnostic> {
  const status = aiStatus();
  const visionModel = env.AI_VISION_MODEL.trim() || env.AI_MODEL;
  const dedicated = Boolean(env.AI_VISION_MODEL.trim());

  if (!status.configured) {
    return {
      configured: false,
      text: { ok: false, model: env.AI_MODEL, detail: status.reason ?? "AI is not configured." },
      vision: {
        attempted: false,
        ok: false,
        model: visionModel,
        dedicated,
        detail: status.reason ?? "AI is not configured.",
      },
      status: "NOT_CONFIGURED",
      detail: status.reason ?? "AI is not configured.",
    };
  }

  const textResult = await completeJson(
    {
      system: 'Return JSON only: {"ok":true,"capability":"text"}',
      user: "Connection diagnostic. Return the JSON object exactly.",
      maxTokens: 100,
      jobType: "diagnostic.ai.text",
    },
    TEXT_PROBE,
  );
  const text = {
    ok: textResult.ok,
    model: env.AI_MODEL,
    detail: textResult.ok
      ? `${env.AI_PROVIDER} · ${env.AI_MODEL} returned valid structured JSON.`
      : textResult.error,
  };
  if (!textResult.ok) {
    return {
      configured: true,
      text,
      vision: {
        attempted: false,
        ok: false,
        model: visionModel,
        dedicated,
        detail: "Vision was not tested because structured text generation failed.",
      },
      status: "NEEDS_ATTENTION",
      detail: `Text: FAILED. ${text.detail}`,
    };
  }

  const visionResult = await completeJson(
    {
      system:
        'Read the attached image. Answer with JSON only: {"colour":"red"|"green"|"blue"} describing the dominant colour.',
      user: "What is the dominant colour of this image?",
      maxTokens: 100,
      model: visionModel,
      images: [syntheticColourDataUrl()],
      jobType: "diagnostic.ai.vision",
    },
    VISION_PROBE,
  );
  const visionOk = visionResult.ok && visionResult.data.colour === "red";
  const vision = {
    attempted: true,
    ok: visionOk,
    model: visionModel,
    dedicated,
    detail: visionOk
      ? `The synthetic test image was read correctly with ${visionModel}${dedicated ? "" : " (AI_VISION_MODEL is blank, so AI_MODEL is used for vision)"}.`
      : visionResult.ok
        ? `${visionModel} answered but did not read the test image correctly (expected red). Image input is not reliable.`
        : visionResult.error,
  };

  return {
    configured: true,
    text,
    vision,
    status: visionOk ? "CONNECTED" : "NEEDS_ATTENTION",
    detail: `Text: OK (${env.AI_MODEL}). Vision: ${visionOk ? "OK" : "FAILED"} (${visionModel}). ${vision.detail}`,
  };
}
