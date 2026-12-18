import { describe, expect, it } from "vitest";
import { explicitA351ValveBody, valvePoundPressureClass } from "../src/lib/catalog/valveIntake";
import { finalizeItems } from "../src/lib/ai/extract";
import { buildIndustrialSpec, withoutPackageValveMetadata } from "../src/lib/catalog/industrialSpec";
import { resolveIndustrialSpecFromPackage } from "../src/lib/workflow/procurementSufficiency";
import { buildUnattendedSearchQueries, normalizeIndustrialSearchEvidence } from "../src/lib/sourcing/queries";
import { ExtractedItemSchema } from "../src/lib/validation/extraction";

describe("source-grounded valve intake", () => {
  it.each([
    ["VLV-GATE BW, 150LBS, API600, ASTM A352 LCB", "CLASS150"],
    ["Gate valve 600 LBS BW, API 600, body ASTM A351 CF3M", "CLASS600"],
    ["CHECK VALVE, 800 LBS API 602", "CLASS800"],
  ])("normalizes explicit valve shorthand: %s", (value, expected) => {
    expect(valvePoundPressureClass(value, "EA")).toBe(expected);
  });

  it.each([
    "Unspecified valves, weight 150 lbs", "150 lbs shipping weight for gate valves",
    "Valve, total quantity: 150 lbs", "Gate valve 600 lbs/valve shipping weight",
    "150 lbs carbon steel stock", "Gate valve catalogue lists 150 LBS or 600 LBS",
  ])("does not convert mass or ambiguous catalogue options: %s", (value) => {
    expect(valvePoundPressureClass(value)).toBeNull();
  });

  it.each([
    "GATE FLG, API 600, ASTM A351 GRADE CF3M + NACE MR0175, 600 LBS, RF, AS PER ASME B16.5, BOLTED BONNET STEM : O.S.&YOKE/R.S.N.R.O. FLEXIBLE WEDGE, TRIM : AISI 316L, HANDWHEEL OPERATED",
    "GLOBE FLG, ASME B16.34, ASTM A351 GRADE CF3M +NACE MR0175, 600 LBS, RF, AS PER ASME B16.5, BOLTED BONNET, STEM : O.S. & YOKE / R.S.R.O., SWIVEL PLUG DISC, TRIM : AISI 316L, HANDWHEEL OPERATED",
    "DUAL CHK WAF, API 594 TYPE A, ASTM A351 GRADE CF3M+ NACE MR0175, 600 LBS, HORIZONTAL OR VERTICAL INSTALLATION, WAFER LUG TYPE BETWEEN FLANGES, AS PER ASME B16.5, TRIM : AISI 316L",
  ])("uses the exact source pressure and body grade for abbreviated workbook items", (description) => {
    const raw = ExtractedItemSchema.parse({
      description, quantity: 2, unit: "EA", size: "6", material: "SS316L",
    });
    const [result] = finalizeItems([raw], { industrial: true });
    expect(result).toMatchObject({ description, category: "Valves", material: "A351", grade: "A351CF3M", pressureRating: "CLASS600" });
    expect(result.industrialSpec?.attributes.pressureClass).toBe("CLASS600");
    const resolved = resolveIndustrialSpecFromPackage(result.industrialSpec!, result, [
      "Workbook row 1: GATE SW ISO 15761 800#",
      "Workbook row 2: GATE FLG API 600 150 LBS",
    ]);
    expect(resolved.spec.attributes.pressureClass).toBe("CLASS600");
  });

  it("separates the exact workbook ball and seat materials from the single stated cast body", () => {
    const description = "BALL FLG RB LP, 2 PIECE SPLIT BODY, TRUNNION BALL, API 6D, ASTM A351 GRADE CF3M + NACE MR0175, 600 LBS, RF, AS PER ASME B16.5, AISI 316L BALL \u2010SEATS PTFE\u2010 LEVER OPERATED";
    const raw = ExtractedItemSchema.parse({ description, quantity: 2, unit: "EA", size: "2", material: "SS316L" });
    expect(finalizeItems([raw], { industrial: true })[0]).toMatchObject({
      description, material: "A351", grade: "A351CF3M", pressureRating: "CLASS600",
    });
    expect(explicitA351ValveBody(description.replace("CF3M", "CF3M or ASTM A351 CF8M"))).toBeNull();
    expect(explicitA351ValveBody(description.replace("SEATS PTFE", "LEVER"))).toBeNull();
    expect(explicitA351ValveBody(description.replace("API 6D", "ASME B16.5"))).toBeNull();
    expect(explicitA351ValveBody(description + ", optional ASTM A351 CF8M")).toBeNull();
  });

  it("keeps row 18 a wafer check valve and never borrows another row's handwheel", () => {
    const description = "DUAL CHK WAF, API 594 TYPE A, ASTM A351 GRADE CF3M, 600 LBS, AS PER ASME B16.5, TRIM : AISI 316L";
    const item = ExtractedItemSchema.parse({ description, quantity: 2, unit: "EA", size: "6", material: "A351" });
    const [normalized] = finalizeItems([item], { industrial: true });
    const spec = normalized.industrialSpec!;
    expect(spec.attributes.valveType).toBe("check");
    expect(spec.attributes.operation).toBeUndefined();
    const resolved = resolveIndustrialSpecFromPackage(spec, normalized, ["GATE FLG, API 600, 800#, HANDWHEEL OPERATED"]);
    expect(resolved.spec.attributes.valveType).toBe("check");
    expect(resolved.spec.attributes.operation).toBeUndefined();
    expect(resolved.filledKeys).not.toContain("operation");
    const legacy = buildIndustrialSpec("Valves", { ...spec.attributes, valveType: "gate", operation: "Handwheel" }, {
      attributeProvenance: {
        valveType: { source: "DOCUMENT_EXTRACTED", ref: "package:3" },
        operation: { source: "DOCUMENT_EXTRACTED", ref: "package:3" },
      },
    });
    const repaired = withoutPackageValveMetadata(legacy, description);
    expect(repaired.attributes.valveType).toBe("check");
    expect(repaired.attributes.operation).toBeUndefined();
    expect(legacy.attributes.operation).toBe("Handwheel");
    expect(normalizeIndustrialSearchEvidence(description)).toContain("dual plate wafer check valve");
    expect(buildUnattendedSearchQueries({ ...normalized, location: "UAE" })[0]).toContain("dual plate wafer check valve");
  });

  it("does not hydrate a blank item pressure from another workbook row or ambiguous package defaults", () => {
    const description = "LIFT CHK FLG ISO 15761 A350 LF2";
    const spec = buildIndustrialSpec("Valves", { valveType: "check valve" });
    const result = resolveIndustrialSpecFromPackage(spec, { description }, [
      "Workbook row 1: GATE SW ISO 15761 800#",
      "Workbook row 2: GATE FLG API 600 150 LBS",
    ]);
    expect(result.spec.attributes.pressureClass).toBeUndefined();
    expect(result.filledKeys).not.toContain("pressureClass");
    expect(valvePoundPressureClass(description + " 150LBS")).toBe("CLASS150");
    expect(valvePoundPressureClass("BALL FLG ISO 17292 150 LBS")).toBe("CLASS150");
    expect(valvePoundPressureClass("GATE FLG packing weight 150 lbs")).toBeNull();
  });

  it("keeps explicit source body grade separate from the trim and preserves facts", () => {
    const description = "VLV-GATE BW, 600 LBS API 600, BODY ASTM A351 CF3M, TRIM AISI316L";
    expect(explicitA351ValveBody(description)).toEqual({ material: "A351", grade: "A351 CF3M" });
    expect(explicitA351ValveBody("Gate valve ASTM A351 CF3M and AISI316L trim")).toBeNull();
    expect(explicitA351ValveBody("Gate valve body ASTM A351 CF3M or body ASTM A351 CF8M, AISI316L trim")).toBeNull();
    expect(valvePoundPressureClass("Gate valve 600 lbs", "lb")).toBeNull();
    const draft = ExtractedItemSchema.parse({
      description, quantity: 2, unit: "EA", size: "6", material: "SS316L", grade: "316L", standard: "API 600",
    });
    const [result] = finalizeItems([draft], { industrial: true });
    expect(result).toMatchObject({ description, quantity: 2, material: "A351", grade: "A351CF3M", pressureRating: "CLASS600" });
    expect(result.industrialSpec?.attributes.pressureClass).toBe("CLASS600");
  });
});
