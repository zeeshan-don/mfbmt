import { describe, expect, it } from "vitest";
import { buildIndustrialSpec } from "../src/lib/catalog/industrialSpec";
import {
  evaluateProcurementSufficiency,
} from "../src/lib/workflow/procurementSufficiency";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { inspectStoredLineEvidence } from "../src/lib/workflow/sourceRowSafety";
import { enquiryOverviewAttention } from "../src/lib/enquiries/overview-attention";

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

    expect(result.canProcure).toBe(true);
    expect(result.blockingMissing).toEqual([]);
  });

  it("does not resolve missing material or size from another row or an unrelated attachment", () => {
    const line = {
      description: "Blind flange RF, Class 150",
      category: "Flanges",
      quantity: 5,
      unit: "pcs",
      missingFields: ["Nominal size", "Material"],
    };
    // The extra property represents an older caller; raw package strings no
    // longer establish evidence even if they are still supplied by a caller.
    const untrustedContext = {
      industrialSpec: null,
      packageEvidence: [{ source: "different item", text: "6 inch WN flange 304L stainless steel" }],
    };
    const result = evaluateProcurementSufficiency(line, untrustedContext);
    expect(result.resolvedOnLine).toEqual([]);
    expect(result.ignoredOptional).toEqual(["Nominal size", "Material"]);
    expect(result.derived).toEqual([]);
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

  it("holds an old row with a borrowed size/grade, even when copied into top-level fields", () => {
    const spec = buildIndustrialSpec("Flanges", {
      nominalSize: "6", grade: "304L", pressureClass: "CLASS150",
    }, { attributeProvenance: {
      nominalSize: { source: "DOCUMENT_EXTRACTED", ref: "package:2" },
      grade: { source: "DOCUMENT_EXTRACTED", ref: "package:3" },
      pressureClass: { source: "CUSTOMER_STATED" },
    } });
    const line = {
      description: "Blind flange RF, Class 150", category: "Flanges",
      size: "6", grade: "304L", quantity: 5, unit: "pcs", missingFields: "[]",
      industrialSpecJson: JSON.stringify(spec),
    };
    const current = inspectStoredLineEvidence(spec, line.description);
    expect(current.unboundFields).toEqual(["nominalSize", "grade"]);
    expect(current.spec.attributes).toEqual({ pressureClass: "CLASS150" });
    expect(spec.attributes.nominalSize).toBe("6");
    const ready = procurementReadiness(line);
    expect(ready).toMatchObject({ status: "NEEDS_REVIEW", canRequest: false, reasons: ["unverified_package_specs"] });
    const overview = enquiryOverviewAttention({
      lines: [{ id: "l1", lineNo: 1, needsProductReview: true, covered: false, productReviewReasons: ready.reasons }],
      discovery: [], evidence: [], sends: [],
    });
    expect(overview.groups[0]).toMatchObject({ key: "PRODUCT_SOURCE", lineNumbers: [1] });
  });

  it("preserves a technical specification explicitly linked to this source row", () => {
    const spec = buildIndustrialSpec("Pipes", { grade: "A106" }, {
      attributeProvenance: { grade: { source: "DOCUMENT_EXTRACTED", ref: "spec.pdf#page=5:line=9" } },
    });
    expect(inspectStoredLineEvidence(spec, "Carbon steel pipe")).toEqual({ spec, unboundFields: [] });
  });

  it("does not use another pipe row's schedule to derive wall thickness", () => {
    const spec = buildIndustrialSpec("Pipes", { nominalSize: "6", schedule: "SCH 40" }, {
      attributeProvenance: { schedule: { source: "DOCUMENT_EXTRACTED", ref: "package:2" } },
    });
    expect(evaluateProcurementSufficiency({
      description: "6 inch pipe", category: "Pipes", quantity: 4, unit: "m",
      industrialSpecJson: JSON.stringify(spec),
    }).derived).toEqual([]);
  });

  it("holds a guessed legacy unit, not a unit actually confirmed by the owner", () => {
    const row = {
      description: "Valve", quantity: 4, unit: "pcs", missingFields: "[]",
      extractedJson: JSON.stringify({ procurementIssues: ["unit_missing_or_invalid"] }),
    };
    expect(procurementReadiness(row)).toMatchObject({ canRequest: false, missingFields: ["Unit"] });
    expect(procurementReadiness({ ...row, unit: "set", specConfirmedAt: new Date() }).canRequest).toBe(true);
    expect(procurementReadiness({ ...row, extractedJson: null, unit: null }).canRequest).toBe(false);
  });
});
