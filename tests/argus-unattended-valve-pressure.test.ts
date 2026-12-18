import { valvePressureNeedsConfirmation } from "../src/lib/sourcing/valvePressureEvidence";
import { describe, expect, it } from "vitest";
import { offeredSpecMismatch, valveListingConflict } from "../src/lib/unattended/discovery";

describe("unattended valve pressure qualification", () => {
  const requested = {
    description: "GATE FLG 150LBS API 600 ASTM A351 CF3M",
    pressureRating: "CLASS 150",
    grade: null, material: null, size: null, standard: null,
  };

  it("disqualifies a catalogue showing only an explicitly wrong pressure class", async () => {
    await expect(offeredSpecMismatch(requested, {}, "Forged gate valve, Class 600")).resolves.toMatch(/pressure class differs/i);
  });

  it("does not disqualify a matching Class 600 catalogue or ambiguous family-wide catalogue on pressure alone", async () => {
    await expect(offeredSpecMismatch({ ...requested, description: "GATE FLG 600LBS", pressureRating: "600 LBS" }, {},
      "Gate valve, ASME B16.34 Class 600")).resolves.toBeNull();
    await expect(offeredSpecMismatch(requested, {}, "API 600 gate valve catalogue, Class 150 or 600")).resolves.toBeNull();
  });
});

describe("unattended valve design and flange interface qualification", () => {
  const route0003 = {
    description: "GATE FLG, 150LBS, API 602, ASTM A351 CF3M, AS PER ASME B16.5",
    pressureRating: "CLASS150",
    grade: null, material: null, size: null, standard: "API 602",
  };

  it("requires B16.5 from the exact 0003 workbook shape in addition to typed valve design", async () => {
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M, ASME B16.5 flanged ends")).resolves.toBeNull();
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M, ASME B16.47 flanged ends")).resolves.toMatch(/flange interface standard conflicts/i);
  });

  it("does not mistake an ASME B16.34 valve design or mixed interface catalogue for an exact B16.5 connection", async () => {
    const b1634 = { ...route0003, standard: "ASME B16.34" };
    await expect(offeredSpecMismatch(b1634, { standard: "ASME B16.34" },
      "ASME B16.34 gate valve Class 150")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
    await expect(offeredSpecMismatch(b1634, { standard: "ASME B16.34" },
      "ASME B16.34 gate valve Class 150. Connections B16.5 and B16.47.")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
  });
});
describe("exact product listing contradicts mixed catalogue copy", () => {
  const globe = {
    description: "GLOBE FLG, ASME B16.34, ASTM A351 GRADE CF3M, 600 LBS, RF, AS PER ASME B16.5",
    size: "2", pressureRating: "CLASS600", standard: "ASME B16.34",
  };
  it("blocks the wrong scoped valve SKU from the title or its product path", () => {
    const url = "https://pipes.example/products/a351-cf3m-3-in-cl300-rf.html";
    expect(valveListingConflict(globe, { url })).toMatch(/pressure class/i);
    expect(valveListingConflict(globe, { title: "3 IN, CL300, Globe Valve ASTM A351 CF3M RF" })).toMatch(/pressure class/i);
    expect(valveListingConflict(globe, { title: "3 IN Globe Valve ASTM A351 CF3M Class 600" })).toMatch(/nominal size/i);
    expect(valveListingConflict(globe, { title: "2 IN Globe Valve ASTM A351 CF3M Class 600" })).toBeNull();
  });
  it("blocks API 608-only against raw ISO 17292 even when the typed field says B16.5", async () => {
    const ball = { ...globe, description: "BALL FLG, ISO 17292, 600 LBS, ASME B16.5", standard: "ASME B16.5", material: null, grade: null };
    expect(valveListingConflict(ball, { title: "Ball valve, API 608, 2 IN Class 600" })).toMatch(/standard conflicts/i);
    await expect(offeredSpecMismatch(ball, {}, "Ball valve API 608 Class 600 ASME B16.5")).resolves.toMatch(/standard conflicts/i);
    await expect(offeredSpecMismatch(ball, {}, "Ball valve catalog: API 608 and ISO 17292, Class 600, ASME B16.5")).resolves.toMatch(/catalogue lead/i);
  });
  it("makes pooled class alternatives and missing class evidence review-only", () => {
    const review = (offeredEvidence: string) => valvePressureNeedsConfirmation({
      requestedDescription: globe.description, requestedPressure: globe.pressureRating, offeredEvidence,
    });
    expect(review("Globe valve catalog: Class 300 or 600")).toBe(true);
    expect(review("Globe valve A351 CF3M")).toBe(true);
    expect(review("Globe valve Class 600")).toBe(false);
  });
});
