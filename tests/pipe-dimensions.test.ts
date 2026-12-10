import { describe, expect, it } from "vitest";
import { lookupPipeDimensions, parseNominalPipeSize, parseSchedule } from "../src/lib/catalog/pipeDimensions";

describe("ASME B36.10M pipe dimensions", () => {
  it("parses nominal sizes and schedules", () => {
    expect(parseNominalPipeSize("1-1/2")).toBe(1.5);
    expect(parseNominalPipeSize("1.5")).toBe(1.5);
    expect(parseNominalPipeSize("6")).toBe(6);
    expect(parseSchedule("S-40")).toBe("40");
    expect(parseSchedule("Sch 80")).toBe("80");
    expect(parseSchedule("S-XS")).toBe("XS");
  });

  it("returns known dimensions", () => {
    expect(lookupPipeDimensions("6", "S-40")).toMatchObject({
      nps: 6,
      outsideDiameterMm: 168.3,
      wallThicknessMm: 7.11,
      source: "ASME B36.10M",
    });
    expect(lookupPipeDimensions("3", "S-80")).toMatchObject({
      nps: 3,
      outsideDiameterMm: 88.9,
      wallThicknessMm: 7.62,
    });
    expect(lookupPipeDimensions("1.5", "S-80")).toMatchObject({
      outsideDiameterMm: 48.3,
      wallThicknessMm: 5.08,
    });
  });

  it("does not invent unsupported sizes or schedules", () => {
    expect(lookupPipeDimensions("2", "S-20")).toBeNull();
    expect(lookupPipeDimensions("42", "S-40")).toBeNull();
    expect(lookupPipeDimensions(null, "S-40")).toBeNull();
  });
});