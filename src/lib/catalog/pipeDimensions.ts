/**
 * ASME B36.10M pipe dimensions for the common carbon-steel sizes.
 *
 * Only values supported by the standard table are returned. An unknown size or
 * schedule returns null so the caller can report the attribute as missing
 * instead of inventing a wall thickness.
 */

export type PipeDimensionSource = "ASME B36.10M";

export type PipeDimensions = {
  nps: number;
  outsideDiameterMm: number;
  wallThicknessMm: number;
  schedule: string;
  source: PipeDimensionSource;
};

type SizeRow = {
  nps: number;
  odMm: number;
  schedules: Record<string, number | null>;
};

// OD values and wall thicknesses in millimetres from ASME B36.10M.
// XS is identical to Schedule 80 up to NPS 8; STD is identical to Schedule 40.
const PIPE_TABLE: SizeRow[] = [
  { nps: 0.5, odMm: 21.3, schedules: { "10": 2.11, "40": 2.77, "80": 3.73, XS: 3.73, "160": 4.78 } },
  { nps: 0.75, odMm: 26.7, schedules: { "10": 2.11, "40": 2.87, "80": 3.91, XS: 3.91, "160": 5.56 } },
  { nps: 1, odMm: 33.4, schedules: { "10": 2.77, "40": 3.38, "80": 4.55, XS: 4.55, "160": 6.35 } },
  { nps: 1.25, odMm: 42.2, schedules: { "10": 2.77, "40": 3.56, "80": 4.85, XS: 4.85, "160": 6.35 } },
  { nps: 1.5, odMm: 48.3, schedules: { "10": 2.77, "40": 3.68, "80": 5.08, XS: 5.08, "160": 7.14 } },
  { nps: 2, odMm: 60.3, schedules: { "10": 2.77, "40": 3.91, "80": 5.54, XS: 5.54, "160": 8.74 } },
  { nps: 2.5, odMm: 73.0, schedules: { "10": 3.05, "40": 5.16, "80": 7.01, XS: 7.01, "160": 9.53 } },
  { nps: 3, odMm: 88.9, schedules: { "10": 3.05, "40": 5.49, "80": 7.62, XS: 7.62, "160": 11.13 } },
  { nps: 3.5, odMm: 101.6, schedules: { "10": 3.05, "40": 5.74, "80": 8.08, XS: 8.08, "160": null } },
  { nps: 4, odMm: 114.3, schedules: { "10": 3.05, "40": 6.02, "80": 8.56, XS: 8.56, "160": 13.49 } },
  { nps: 5, odMm: 141.3, schedules: { "10": 3.40, "40": 6.55, "80": 9.53, XS: 9.53, "160": 15.88 } },
  { nps: 6, odMm: 168.3, schedules: { "10": 3.40, "40": 7.11, "80": 10.97, XS: 10.97, "160": 18.26 } },
  { nps: 8, odMm: 219.1, schedules: { "10": 3.76, "40": 8.18, "80": 12.70, XS: 12.70, "160": 23.01 } },
];

const SIZE_ALIASES: Record<string, number> = {
  "1/2": 0.5,
  "3/4": 0.75,
  "1": 1,
  "1-1/4": 1.25,
  "1 1/4": 1.25,
  "1.25": 1.25,
  "1-1/2": 1.5,
  "1 1/2": 1.5,
  "1.5": 1.5,
  "2": 2,
  "2-1/2": 2.5,
  "2 1/2": 2.5,
  "2.5": 2.5,
  "3": 3,
  "3-1/2": 3.5,
  "3 1/2": 3.5,
  "3.5": 3.5,
  "4": 4,
  "5": 5,
  "6": 6,
  "8": 8,
};

export function parseNominalPipeSize(value: string | null | undefined): number | null {
  if (!value) return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/["”]/g, "")
    .replace(/\b(?:nps|dn|nb)\s*/g, "")
    .replace(/\s*(?:inch|in|mm)\b/g, "")
    .trim();
  if (!cleaned) return null;
  const direct = SIZE_ALIASES[cleaned];
  if (direct != null) return direct;
  const fractional = cleaned.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (fractional) {
    const numerator = Number(fractional[1]);
    const denominator = Number(fractional[2]);
    if (denominator > 0) return numerator / denominator;
  }
  const numeric = Number(cleaned);
  return Number.isFinite(numeric) ? numeric : null;
}

export function parseSchedule(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.toUpperCase().replace(/\s+/g, "");
  if (/SCH(?:EDULE)?XXS|\bXXS\b/.test(text)) return "XXS";
  if (/SCH(?:EDULE)?XS|\bXS\b/.test(text)) return "XS";
  if (/\bSTD\b/.test(text)) return "40";
  const match = text.match(/(?:SCH(?:EDULE)?|S)[-]?(\d{1,3})/);
  if (match) return match[1];
  if (/^(\d{1,3})$/.test(text)) return text;
  return null;
}

export function lookupPipeDimensions(
  nominalSize: string | null | undefined,
  schedule: string | null | undefined,
): PipeDimensions | null {
  const nps = parseNominalPipeSize(nominalSize);
  const parsedSchedule = parseSchedule(schedule);
  if (nps == null || !parsedSchedule) return null;
  const row = PIPE_TABLE.find((entry) => entry.nps === nps);
  if (!row) return null;
  const wallThicknessMm = row.schedules[parsedSchedule];
  if (wallThicknessMm == null) return null;
  return {
    nps,
    outsideDiameterMm: row.odMm,
    wallThicknessMm,
    schedule: parsedSchedule,
    source: "ASME B36.10M",
  };
}