import { describe, expect, it } from "vitest";
import { industrialSpecFromFields } from "../src/lib/catalog/industrialSpec";
import {
  evaluateProcurementSufficiency,
  resolveIndustrialSpecFromPackage,
} from "../src/lib/workflow/procurementSufficiency";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

describe("procurement sufficiency", () => {
  it("proceeds for a complete pipe spec and derives dimensions from the standard", () => {
    const result = evaluateProcurementSufficiency(
      {
        description: "6-inch seamless pipe, SCH 40, ASTM A106 Grade B",
        category: "Pipes",
        quantity: 10,
        unit: "m",
        missingFields: ["Outside diameter", "Wall thickness", "End preparation", "Coating"],
        industrialSpecJson: JSON.stringify({
          category: "Pipes",
          attributes: {
            material: "Carbon steel",
            grade: "Grade B",
            nominalSize: "6",
            schedule: "SCH 40",
            standard: "ASTM A106",
          },
          missingRequired: ["Outside diameter", "Wall thickness", "End preparation"],
        }),
      },
    );

    expect(result.canProcure).toBe(true);
    expect(result.blockingMissing).toEqual([]);
    expect(result.derived).toEqual(
      expect.arrayContaining([
        { field: "Outside diameter", source: "ASME B36.10M" },
        { field: "Wall thickness", source: "ASME B36.10M" },
      ]),
    );
    expect(result.ignoredOptional).toContain("End preparation");
    expect(result.ignoredOptional).toContain("Coating");
  });

  it("asks only for genuinely missing pipe essentials", () => {
    const result = evaluateProcurementSufficiency(
      {
        description: "Stainless steel pipe, 6-inch",
        category: "Pipes",
        quantity: 5,
        unit: "m",
        missingFields: ["Grade", "Schedule", "Standard", "Outside diameter", "Wall thickness", "End preparation"],
        industrialSpecJson: JSON.stringify({
          category: "Pipes",
          attributes: {
            material: "Stainless steel",
            nominalSize: "6",
          },
          missingRequired: ["Grade", "Schedule", "Standard", "Outside diameter", "Wall thickness", "End preparation"],
        }),
      },
    );

    expect(result.canProcure).toBe(false);
    expect(result.blockingMissing).toEqual(expect.arrayContaining(["Grade", "Schedule", "Standard"]));
    expect(result.blockingMissing).not.toContain("End preparation");
  });

  it("resolves a missing field from the enquiry package instead of asking", () => {
    const result = evaluateProcurementSufficiency(
      {
        description: "Stainless steel pipe, 6-inch",
        category: "Pipes",
        quantity: 5,
        unit: "m",
        missingFields: ["Material", "Grade", "Schedule", "Standard"],
        industrialSpecJson: JSON.stringify({
          category: "Pipes",
          attributes: { nominalSize: "6" },
          missingRequired: ["Material", "Grade", "Schedule", "Standard"],
        }),
      },
      { packageEvidence: [{ source: "attachment:spec.pdf", text: "Material: carbon steel, grade A106, schedule 40, ASTM A106" }] },
    );

    expect(result.foundInPackage.map((item) => item.field)).toEqual(
      expect.arrayContaining(["Material", "Grade", "Schedule", "Standard"]),
    );
    expect(result.canProcure).toBe(true);
  });

  it("does not treat a passing mention of a field name as a stated value", () => {
    const result = evaluateProcurementSufficiency(
      {
        description: "Stainless steel pipe, 6-inch",
        category: "Pipes",
        quantity: 5,
        unit: "m",
        missingFields: ["Grade", "Schedule", "Standard"],
      },
      { packageEvidence: ["Please see the attached schedule for details. Grade to be confirmed."] },
    );

    expect(result.foundInPackage).toEqual([]);
    expect(result.canProcure).toBe(false);
    expect(result.blockingMissing).toEqual(expect.arrayContaining(["Grade", "Schedule", "Standard"]));
  });

  it("does not block a stale missing field that the line already records", () => {
    const result = evaluateProcurementSufficiency({
      description: "6-inch stainless steel pipe, schedule 40",
      category: "Pipes",
      quantity: 5,
      unit: "m",
      missingFields: ["Material", "Schedule", "End preparation"],
      industrialSpecJson: JSON.stringify({
        category: "Pipes",
        attributes: { material: "Stainless steel", schedule: "SCH 40" },
        missingRequired: [],
      }),
    });

    expect(result.canProcure).toBe(true);
    expect(result.blockingMissing).toEqual([]);
  });

  it("keeps readiness green when the stored missing list is stale but the spec has the value", () => {
    const readiness = procurementReadiness({
      description: "6-inch stainless steel pipe, schedule 40",
      category: "Pipes",
      quantity: 5,
      unit: "m",
      missingFields: JSON.stringify(["Material", "Schedule"]),
      industrialSpecJson: JSON.stringify({
        version: 1,
        category: "Pipes",
        attributes: { material: "Stainless steel", schedule: "SCH 40" },
        missingRequired: [],
        missingOptional: [],
        confidence: {},
        source: "EXTRACTED",
      }),
    });

    expect(readiness.missingFields).toEqual([]);
    expect(readiness.canRequest).toBe(true);
  });

  it("merges package evidence into only missing attributes and preserves provenance", () => {
    const spec = industrialSpecFromFields("Pipes", {
      description: "6 inch carbon steel pipe, schedule 40",
      material: "Carbon steel",
      size: "6 inch",
      schedule: "SCH 40",
    });
    expect(spec).not.toBeNull();

    const resolved = resolveIndustrialSpecFromPackage(
      spec!,
      {
        description: "6 inch carbon steel pipe, schedule 40",
        material: "Carbon steel",
        size: "6 inch",
        schedule: "SCH 40",
      },
      [{ source: "attachment:spec.pdf", text: "Grade: A106, standard ASTM A106" }],
    );

    expect(resolved.filledKeys).toEqual(expect.arrayContaining(["grade", "standard"]));
    expect(resolved.spec.attributes.material).toBe("Carbon steel");
    expect(resolved.spec.attributes.grade).toMatch(/A106/i);
    expect(resolved.spec.attributeProvenance?.grade).toMatchObject({
      source: "DOCUMENT_EXTRACTED",
      ref: "attachment:spec.pdf",
    });
    expect(resolved.spec.missingRequired).not.toContain("Grade");
  });
});