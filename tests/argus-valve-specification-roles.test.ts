import { describe, expect, it } from "vitest";
import { a351CastGrade, a351CastGradeEvidence, compareSupplierSpecificationRoles } from "../src/lib/sourcing/queries";

describe("valve specification roles", () => {
  it.each(["API 600", "API 602", "API 594", "API 608", "API 609", "API 6D", "ISO 17292", "ISO 15761"])(
    "does not substitute ASME flange dimensions for %s",
    (standard) => {
      expect(compareSupplierSpecificationRoles({ standard }, { standard: "ASME B16.5" }, "Carbon steel valve with ASME B16.5 flanges"))
        .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: true });
      expect(compareSupplierSpecificationRoles({ standard }, { standard: "ASME B16.5" }, standard + " design with ASME B16.5 flanges"))
        .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: false });
    },
  );

  it("requires correct flange dimension separately when the enquiry requests both standards", () => {
    const wanted = { standard: "API 600 / ASME B16.5" };
    expect(compareSupplierSpecificationRoles(wanted, { standard: "API 600" }, "API 600 valve"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: true });
    expect(compareSupplierSpecificationRoles(wanted, { standard: "API 600" }, "API 600 valve ASME B16.5 flange connection"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: false });
    expect(compareSupplierSpecificationRoles(wanted, { standard: "API 600" }, "API 600 valve ASME B16.47 flange connection"))
      .toMatchObject({ standardMismatch: true });
  });

  it("rejects explicitly incompatible designs and holds mixed, conflicting catalogue evidence", () => {
    expect(compareSupplierSpecificationRoles({ standard: "API600" }, { standard: "API 602" }, "API 602 gate valve ASME B16.5"))
      .toMatchObject({ standardMismatch: true, dimensionUnconfirmed: false });
    expect(compareSupplierSpecificationRoles({ standard: "API600" }, { standard: "API 602" }, "Catalogue: API 602 valve; product lines include API 600"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: true });
  });

  it("treats A351 as a material specification and keeps CF3M distinct from CF8M and 316L", () => {
    const wanted = { standard: "API 600", material: "A351CF3M", grade: "A351 CF3M" };
    expect(a351CastGrade("CF-3M")).toBeNull();
    expect(a351CastGrade("ASTM A351 Grade CF-3M")).toBe("CF3M");
    expect(a351CastGradeEvidence("CF3M", "ASTM A351", "CF-3M", null, "")).toBe("MATCH");
    expect(a351CastGradeEvidence("CF3M", "ASTM A351", "CF8M", null, "")).toBe("MISMATCH");
    expect(a351CastGradeEvidence("CF3M", "ASTM A351", null, null, "ASTM A351 CF3M / CF8M valves")).toBe("UNCONFIRMED");
    expect(a351CastGradeEvidence("CF3M", "316L", null, null, "316L stainless steel")).toBe("UNCONFIRMED");
    expect(compareSupplierSpecificationRoles(wanted, { standard: "ASTM A351", grade: "CF3M" }, "API 600 valve ASME B16.5"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: false, materialMismatch: false, materialUnconfirmed: false, materialEvidenceConfirmed: true });
    expect(compareSupplierSpecificationRoles(wanted, { standard: "ASTM A351", grade: "CF8M" }, "API 600 valve ASME B16.5"))
      .toMatchObject({ materialMismatch: true });
  });
});
