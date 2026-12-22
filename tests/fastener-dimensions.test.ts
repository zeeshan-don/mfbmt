import { describe, expect, it } from "vitest";
import {
  FINISH_LABELS,
  parseFastenerSpec,
  type FastenerSpec,
} from "../src/lib/fasteners/spec";

function spec(description: string, extra: Partial<Parameters<typeof parseFastenerSpec>[0]> = {}): FastenerSpec {
  return parseFastenerSpec({ description, ...extra });
}

/**
 * The exact WhatsApp wording that MFBMT failed on: the length is written after a
 * space ("M8 30 mm"), not with an "x". The diameter must never be read as the
 * length and the length must never be read as a diameter or a quantity.
 */
describe("context-aware fastener dimensions", () => {

  it.each([
    ["Hex Bolt M16X40-1N+2W", 40],
    ["Hex Bolt M18X45 - 3 N + 4 W", 45],
    ["Hex Bolt M18X45-12N+24W", 45],
    ["Hex Bolt M8x3-1N+2W", 3],
    ["Hex Bolt M8x3x1N+2W", 3],
    ["Hex Bolt M8x3-1 nut + 2 washers", 3],
    ["Hex Bolt M18x45; previous quote M18x2x40", 45],
    ["Hex Bolt M18x45; alternate M18x2x40", 45],
    ["Hex Bolt M18x45; ref. pitch: 2.5 mm", 45],
    ["Hex Bolt M18x45; for the nut pitch: 2.5 mm", 45],
  ])("does not borrow pitch from a kit count or another metric occurrence: %s", (description, lengthMm) => {
    const parsed = spec(description);
    expect(parsed).toMatchObject({ lengthMm, pitchMm: null });
    expect(parsed.provenance?.pitchMm?.originalValue ?? null).toBeNull();
    expect(parsed.threadSeries).not.toBe("METRIC_FINE");
  });

  it.each([
    ["Hex Bolt M16x2x40-1N+2W", 2, 40],
    ["Hex Bolt M16×1.5×40.", 1.5, 40],
    ["Hex Bolt M16-2-40 mm", 2, 40],
    ["Hex Bolt M42x4.5x100", 4.5, 100],
    ["Hex Bolt M16X40-1N+2W; thread pitch: 2 mm", 2, 40],
    ["Hex Bolt M16X40-1N+2W; pitch 2.5 mm", 2.5, 40],
    ["Threaded rod M20 x 2.5 x 2 MTR LONG", 2.5, 2000],
  ])("preserves a separately stated pitch and length: %s", (description, pitchMm, lengthMm) => {
    expect(spec(description)).toMatchObject({ lengthMm, pitchMm });
  });

  it.each([
    "Hex Bolt M8 x 3 x 1ABC123",
    "Hex Bolt M16x1,5x40",
    "Hex Bolt M16x2x40/50",
  ])("does not infer pitch from an incomplete numeric token: %s", (description) => {
    expect(spec(description).pitchMm).toBeNull();
  });

  it("does not borrow dimensions from a later tuple after a bare primary nominal size", () => {
    expect(spec("Hex Bolt M16; alternative M16x2x40")).toMatchObject({ diameter: "M16", pitchMm: null, lengthMm: null });
  });

  it("reads the standalone millimetre length in the reported WhatsApp enquiry", () => {
    const parsed = spec("Hex Bolt M8 30 mm Zinc plated");
    expect(parsed.type).toBe("HEX_BOLT");
    expect(parsed.diameter).toBe("M8");
    expect(parsed.lengthMm).toBe(30);
    expect(parsed.finish).toBe("ZINC_PLATED");
    expect(FINISH_LABELS[parsed.finish!]).toBe("Zinc plated");
  });

  it("reads a standard, stainless material and property class from an x-format callout", () => {
    const parsed = spec("Hex Bolt M10 x 30mm DIN 931 SS316 8.8");
    expect(parsed.type).toBe("HEX_BOLT");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.lengthMm).toBe(30);
    expect(parsed.pitchMm).toBeNull();
    expect(parsed.standard).toBe("DIN 931");
    expect(parsed.material).toBe("SS316");
    expect(parsed.propertyClass).toBe("8.8");
  });

  it("separates diameter, pitch and length in a three-part callout", () => {
    const parsed = spec("Hex Bolt M10 x 1.5 x 30 mm");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.pitchMm).toBe(1.5);
    expect(parsed.lengthMm).toBe(30);
    // M10 x 1.5 is the ISO 261 coarse pitch for M10, so the coarse label stands.
    expect(parsed.threadSeries).toBe("METRIC_COARSE");
  });

  it("labels an explicitly fine metric pitch as fine", () => {
    const parsed = spec("Hex Bolt M10 x 1.25 x 30 mm");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.pitchMm).toBe(1.25);
    expect(parsed.lengthMm).toBe(30);
    expect(parsed.threadSeries).toBe("METRIC_FINE");
  });

  it("keeps a threaded rod length in millimetres and not as a diameter", () => {
    const parsed = spec("Threaded Rod M10 x 3000mm");
    expect(parsed.type).toBe("THREADED_ROD");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.lengthMm).toBe(3000);
  });

  it("converts an explicitly labelled MTR LONG threaded-rod length without inventing pitch", () => {
    const compact=spec("Galvanized threaded rod M18 x 2 MTR LONG");
    expect(compact.diameter).toBe("M18");
    expect(compact.lengthMm).toBe(2000);
    expect(compact.pitchMm).toBeNull();
    expect(compact.provenance?.lengthMm?.originalValue).toBe("2 MTR LONG");
    expect(spec("Threaded rod M20, 1.5 MTRS LONG").lengthMm).toBe(1500);
    expect(spec("Threaded rod M20 x 2.5 x 2 MTR LONG").pitchMm).toBe(2.5);
    expect(spec("Threaded rod M20, 2 MTR LONG or 3 MTR LONG").lengthMm).toBeNull();
    expect(spec("Threaded rod M20, 1 to 3 MTR LONG").lengthMm).toBeNull();
    expect(spec("Threaded rod M20, 1,500 MTR LONG").lengthMm).toBeNull();
    expect(spec("Threaded rod M20, 2 MTR").lengthMm).toBeNull();
    expect(spec("Hex bolt M20, 2 MTR LONG").lengthMm).toBeNull();
    expect(spec("Threaded rod M20, 2 MTR LONG, length 2500 mm").lengthMm).not.toBe(2000);
    expect(spec("Threaded rod M20, 2 MTR LONG", {extraText:"length 2500 mm"}).lengthMm).not.toBe(2000);
  });

  it("reads a metre length for a rod", () => {
    const parsed = spec("Threaded Rod M10 1 m");
    expect(parsed.type).toBe("THREADED_ROD");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.lengthMm).toBe(1000);
  });

  it("treats a nut's size as its diameter, never as a length", () => {
    const parsed = spec("Hex Nut M8");
    expect(parsed.type).toBe("HEX_NUT");
    expect(parsed.diameter).toBe("M8");
    expect(parsed.lengthMm).toBeNull();
    expect(parsed.pitchMm).toBeNull();
  });

  it("does not read a nut's trailing number as a thread pitch", () => {
    const parsed = spec("Hex Nut M10-30");
    expect(parsed.type).toBe("HEX_NUT");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.lengthMm).toBeNull();
    expect(parsed.pitchMm).toBeNull();
  });

  it("treats a washer's millimetre size as its diameter and never as a length", () => {
    const parsed = spec("Flat Washer 20mm Zinc Plated");
    expect(parsed.type).toBe("FLAT_WASHER");
    expect(parsed.diameter).toBe("M20");
    expect(parsed.lengthMm).toBeNull();
    expect(parsed.finish).toBe("ZINC_PLATED");
  });

  it("recovers a length when the diameter is absent from a bolt description", () => {
    const parsed = spec("Hex Bolt 30 mm Zinc plated");
    expect(parsed.type).toBe("HEX_BOLT");
    expect(parsed.diameter).toBeNull();
    expect(parsed.lengthMm).toBe(30);
  });

  it("reads an imperial thread callout without converting it into a metric size", () => {
    const parsed = spec("1/2-13 UNC Hex Bolt 2 in");
    expect(parsed.type).toBe("HEX_BOLT");
    expect(parsed.diameter).toBe("1/2");
    expect(parsed.diameterSystem).toBe("IMPERIAL");
    expect(parsed.threadSeries).toBe("UNC");
    expect(parsed.lengthMm).toBeCloseTo(50.8, 1);
  });

  it("never invents a dimension from an arbitrary number", () => {
    const parsed = spec("Hex Bolt M8");
    expect(parsed.diameter).toBe("M8");
    expect(parsed.lengthMm).toBeNull();
    const quantityOnly = spec("100 pcs hex bolts");
    expect(quantityOnly.lengthMm).toBeNull();
    expect(quantityOnly.diameter).toBeNull();
  });

  it("does not read a bare trailing number as a length or a diameter", () => {
    const parsed = spec("Hex Bolt M8 30");
    expect(parsed.diameter).toBe("M8");
    expect(parsed.lengthMm).toBeNull();
  });

  it("refuses conflicting metric and imperial diameters instead of picking one silently", () => {
    const parsed = spec("Hex Bolt M8 x 1/2 in");
    expect(parsed.diameter).toBe("M8");
    expect(parsed.reviewNotes?.some((note) => /imperial/i.test(note))).toBe(true);
  });
});

describe("fastener provenance", () => {
  it("marks a conventionally inferred coarse thread as SUGGESTED, not customer-stated", () => {
    const parsed = spec("Hex Bolt M10 x 30mm");
    expect(parsed.threadSeries).toBe("METRIC_COARSE");
    expect(parsed.provenance?.threadSeries?.status).toBe("SUGGESTED");
  });

  it("marks an explicitly stated thread series as EXTRACTED", () => {
    const parsed = spec("Hex Bolt M10 x 30mm metric coarse");
    expect(parsed.provenance?.threadSeries?.status).toBe("EXTRACTED");
    expect(parsed.provenance?.threadSeries?.originalValue).toMatch(/coarse/i);
  });

  it("marks stated diameter, length and finish as EXTRACTED with their original wording", () => {
    const parsed = spec("Hex Bolt M8 30 mm Zinc plated");
    expect(parsed.provenance?.diameter?.status).toBe("EXTRACTED");
    expect(parsed.provenance?.diameter?.originalValue).toBe("M8");
    expect(parsed.provenance?.lengthMm?.status).toBe("EXTRACTED");
    expect(parsed.provenance?.lengthMm?.originalValue).toBe("30 mm");
    expect(parsed.provenance?.finish?.status).toBe("EXTRACTED");
  });

  it("does not claim production costs, grades or standards that were not stated", () => {
    const parsed = spec("Hex Bolt M8 30 mm Zinc plated");
    expect(parsed.propertyClass).toBeNull();
    expect(parsed.material).toBeNull();
    expect(parsed.standard).toBeNull();
    expect(parsed.certification).toBeNull();
  });
});

describe("commercial abbreviation handling", () => {
  it("keeps MS Black as a material plus a raw finish token, not as black oxide", () => {
    const parsed = spec("Hex Bolt M8 30 mm MS Black");
    expect(parsed.material).toBe("MS");
    expect(parsed.finish).toBeNull();
    expect(parsed.rawFinishToken).toMatch(/black/i);
  });

  it("reads an Allen key bolt as a socket head cap screw", () => {
    const parsed = spec("Allen Key Bolt M10 x 40mm");
    expect(parsed.type).toBe("SOCKET_HEAD_CAP_SCREW");
    expect(parsed.diameter).toBe("M10");
    expect(parsed.lengthMm).toBe(40);
  });

  it("reads a spring washer size as a diameter only", () => {
    const parsed = spec("Spring Washer M12");
    expect(parsed.type).toBe("SPRING_WASHER");
    expect(parsed.diameter).toBe("M12");
    expect(parsed.lengthMm).toBeNull();
  });
});
