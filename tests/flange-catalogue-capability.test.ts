import { describe, expect, it } from "vitest";
import { extractSpecsFromText } from "../src/lib/sourcing/extract";
import { conflictingFlangeEvidence, flangeNominalSizeEvidence, supplierCatalogueSupportsReview } from "../src/lib/sourcing/queries";

const description = "SW FLG, CL 150, RF x SW END, ASME B16.5, A350-GR.LF2 CL1, S-80";
const catalogue = "ASME B16.5 covers socket weld flanges in small sizes only: NPS 1/2 to 3 in Classes 150, 300 and 600. We make them in A105, A350 LF2, 304L and 316L, with the bore matched to Sch 40, Sch 80 or the schedule you give.";
const size = extractSpecsFromText(catalogue).size!;

describe("flange catalogue capability", () => {
  it("does not mistake the minimum NPS on a real catalogue page for the only size", () => {
    expect(size.trim()).toBe("1/2");
    expect(flangeNominalSizeEvidence(description, "1.5", size, catalogue)).toBe("RANGE");
    expect(flangeNominalSizeEvidence(description, "1", size, catalogue)).toBe("RANGE");
    expect(supplierCatalogueSupportsReview({ description, grade: "A350-GR.LF2 CL1", standard: "ASME B16.5" }, catalogue)).toBe(true);
  });
  it("rejects out-of-range or conflicting single sizes without treating OD mm as NPS", () => {
    expect(flangeNominalSizeEvidence(description, "4", size, catalogue)).toBe("MISMATCH");
    expect(flangeNominalSizeEvidence(description, "1.5", "1/2 inch", "Single size 1/2 inch")).toBe("MISMATCH");
    expect(flangeNominalSizeEvidence(description, "1.5", "1-1/2 inch", "")).toBe("EXACT");
    expect(flangeNominalSizeEvidence(description, "1.5", "48.3 mm", "")).toBeNull();
  });
  it("never treats a weld-neck offering as a socket-weld flange", () => {
    expect(conflictingFlangeEvidence(description, "A350 LF2 Class 1 weld neck flange ASME B16.5 Class 150 raised face"))
      .toMatch(/type conflicts/);
    expect(conflictingFlangeEvidence(description, "A350 LF2 Class 1 socket-weld flange ASME B16.5 Class 150 raised face"))
      .toBeNull();
  });
});

