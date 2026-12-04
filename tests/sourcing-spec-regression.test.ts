import { describe, expect, it } from "vitest";
import { extractThreadDesignation, parseFastenerSpec } from "../src/lib/fasteners/spec";
import { candidateSpecs } from "../src/lib/sourcing/engine";
import { matchProduct } from "../src/lib/inventory/matching";

/**
 * Regression suite taken verbatim from production listings that were rejected as
 * "Diameter differs: requested M10, offered M17/M3/1285/1/4". Those numbers are
 * across-flats sizes, pack counts and part numbers — never thread sizes.
 */

function listing(title: string, snippet = "", size: string | null = null) {
  const candidate = {
    adapter: "PUBLIC_WEB" as const,
    title,
    snippet,
    sourceUrl: "https://example.test/listing",
    supplierName: "Example",
    currency: "AED",
    retrievedAt: new Date(),
    evidence: size ? { specifications: { size } } : {},
  };
  return candidateSpecs(candidate as never, "Industrial Fasteners");
}

function request(description: string) {
  const spec = parseFastenerSpec({ description });
  return {
    description,
    category: "Industrial Fasteners",
    brand: null,
    size: spec.diameter ?? null,
    material: spec.material ?? null,
    grade: spec.propertyClass ?? null,
    pressureRating: null,
    schedule: null,
    standard: spec.standard ?? null,
    fastenerSpec: spec,
    industrialSpec: null,
  };
}

function match(title: string, opts: { snippet?: string; size?: string | null } = {}) {
  return matchProduct(
    request("Hex Nut M10"),
    { ...listing(title, opts.snippet ?? "", opts.size ?? null) },
    { strictStandard: false, equivalences: [] },
  );
}

describe("thread designation extraction", () => {
  it("reads every reliable metric form", () => {
    expect(extractThreadDesignation("Hex Nut M10")?.diameter).toBe("M10");
    expect(extractThreadDesignation("Hex Nut M10-1.5")?.diameter).toBe("M10");
    expect(extractThreadDesignation("Hex Nut M10x1.5")?.diameter).toBe("M10");
    expect(extractThreadDesignation("Hex Nut M10 x 50")?.diameter).toBe("M10");
    expect(extractThreadDesignation("10-1.50 Hex Nut, Zinc")?.diameter).toBe("M10");
    expect(extractThreadDesignation("Metric Hex Nut 10 mm")?.diameter).toBe("M10");
  });

  it("reads an imperial thread callout as a separate system", () => {
    const parsed = extractThreadDesignation('1/4-20 UNC Hex Nut');
    expect(parsed?.diameter).toBe("1/4");
    expect(parsed?.system).toBe("IMPERIAL");
  });

  it("never reads an across-flats, pack size or part number as a diameter", () => {
    expect(extractThreadDesignation("Hex Nut 17 mm AF")).toBeNull();
    expect(extractThreadDesignation("Wrench 13 mm")).toBeNull();
    expect(extractThreadDesignation("Hex nut 1285")).toBeNull();
    expect(extractThreadDesignation("Hex nut 10")).toBeNull();
    expect(extractThreadDesignation("Pack of 100 pieces")).toBeNull();
  });
});

describe("production listings for a Hex Nut M10 request", () => {
  // These five were all NO_MATCH in production. None may be rejected now.
  const production = [
    "Boltsandnuts.Com Hex Nut, M10-1.5, Class 8, Zinc Plated",
    "M10 - Full Nut Hexagon Grade 8 DIN 934 - BZP",
    "Full Hex Nut M10 Zinc Plated | Elliotts",
    "Hex nut — Zinc plated — M10 — 10",
    "10-1.50 Hex Nut, Zinc",
  ];

  for (const title of production) {
    it(`does not reject: ${title}`, () => {
      const result = match(title, { size: "17 mm" });
      expect(result.status).not.toBe("NO_MATCH");
      expect(result.mismatches.join(" ")).not.toContain("Diameter differs");
    });
  }

  it("keeps a genuine M12 nut rejected for an M10 request", () => {
    const result = match("Hex Nut M12 Zinc Plated");
    expect(result.status).toBe("NO_MATCH");
    expect(result.mismatches.join(" ")).toContain("Diameter differs");
  });

  it("keeps a genuine M8 nut rejected for an M10 request", () => {
    const result = match("Hex Nut M8 Zinc Plated");
    expect(result.status).toBe("NO_MATCH");
  });

  it("treats a bare across-flats dimension as unknown, not as a conflict", () => {
    // No thread designation anywhere: 17 mm is the spanner size of an M10 nut.
    const result = match("Zinc plated hexagon nut", { size: "17 mm" });
    expect(result.status).not.toBe("NO_MATCH");
    expect(result.missing).toContain("Diameter");
  });

  it("does not let a snippet mention of 'bolt' change a nut into a bolt", () => {
    // DIN 934 pages routinely mention bolts. The title decides the type.
    const result = match("M10 - Full Nut Hexagon DIN 934", {
      snippet: "Suitable for bolts, screws and studs. Pairs with hex bolts.",
    });
    expect(result.status).not.toBe("NO_MATCH");
    expect(result.mismatches.join(" ")).not.toContain("Fastener type differs");
  });

  it("still rejects a listing whose title names a different product", () => {
    const result = match("Hex Bolt M10 x 50 Zinc Plated");
    expect(result.status).toBe("NO_MATCH");
  });
});
