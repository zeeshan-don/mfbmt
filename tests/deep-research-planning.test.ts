import { describe, expect, it, vi } from "vitest";
import { aiStatus, completeJson } from "../src/lib/ai/provider";
import { governorEnabled, reviewWithGovernor } from "../src/lib/ai/governor";
import { augmentPlanWithAi, buildResearchPlan, planFollowUpQueries, planWiderDiscovery } from "../src/lib/sourcing/research/planner";
import { ResearchPlanSchema } from "../src/lib/validation/research";

vi.mock("../src/lib/ai/provider", () => ({ aiStatus: vi.fn(), completeJson: vi.fn(), DATA_ONLY_RULE: "untrusted data" }));
vi.mock("../src/lib/ai/governor", () => ({ governorEnabled: vi.fn(), reviewWithGovernor: vi.fn() }));

const item = {
  id: "item-1",
  enquiryId: "enq-1",
  description: "Long radius elbow 6 inch carbon steel ASTM A234 WPB schedule 40 class 150 butt weld",
  category: "Fittings",
  brand: null,
  size: "6 inch",
  material: "Carbon Steel",
  grade: "WPB",
  pressureRating: "Class 150",
  schedule: "SCH 40",
  standard: "ASTM A234",
  quantity: 20,
  quantityToSource: 20,
  unit: "pcs",
  missingFields: "[]",
  industrialSpecJson: null,
  fastenerSpecJson: null,
  enquiry: { deliveryLocation: "Dubai, UAE", requestedDeliveryTimeframe: "3 days", urgency: "urgent" },
};

const context = {
  location: "UAE",
  deliveryLocation: "Dubai, UAE",
  deliveryTimeframe: "3 days",
  maxQueries: 40,
};

describe("deep research planner", () => {
  it("lets the independent Governor filter optional search queries without affecting exact baseline searches", async () => {
    vi.mocked(aiStatus).mockReturnValue({ configured: true } as ReturnType<typeof aiStatus>);
    vi.mocked(governorEnabled).mockReturnValue(true);
    const plan = buildResearchPlan(item, context);
    const extra = {
      category: "CATALOGUE",
      objective: "Find a catalogue",
      reason: "Check published specifications",
      requiredEvidence: "Published catalogue page",
    };
    const safeQuery = "LR elbow 6 inch carbon steel ASTM A234 WPB SCH 40 CL150 UAE stockist catalogue";
    const wrongQuery = "LR elbow 4 inch carbon steel ASTM A234 WPB SCH 40 CL150 UAE catalogue";
    vi.mocked(completeJson).mockResolvedValue({ ok: true, data: { queries: [
      { ...extra, query: "unrelated private@example.test" },
      { ...extra, query: safeQuery },
      { ...extra, query: wrongQuery },
    ] } });
    vi.mocked(reviewWithGovernor).mockResolvedValueOnce({ ok: true, data: { approvedIndexes: [1] } })
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    const reviewed = await augmentPlanWithAi(plan);
    expect(reviewed.queries.map(({ query }) => query)).toEqual([...plan.queries.map(({ query }) => query), safeQuery]);
    expect(vi.mocked(reviewWithGovernor).mock.calls[0][0].user).not.toContain("private@example.test");
    expect(await augmentPlanWithAi(plan)).toBe(plan);
  });


  it("preserves an unfamiliar product name when broadening discovery", () => {
    const product = { ...item, description: "PX-900 kiln seal cartridge", category: null, brand: null, size: null, material: null, grade: null, pressureRating: null, schedule: null, standard: null };
    const plan = buildResearchPlan(product, context);
    const broadened = planWiderDiscovery(product, plan, []);
    expect(broadened.some((query) => query.location === "International")).toBe(true);
    expect(broadened.every((query) => query.query.includes(product.description))).toBe(true);
  });

  it("keeps the exact technical specification in the exact query", () => {
    const plan = buildResearchPlan(item, context);
    expect(ResearchPlanSchema.safeParse(plan).success).toBe(true);
    const exact = plan.queries.find((query) => query.category === "EXACT_SPECIFICATION");
    expect(exact).toBeDefined();
    for (const required of ["Long radius elbow", "6 inch", "Carbon Steel", "WPB", "SCH 40", "Class 150", "ASTM A234"]) {
      expect(exact?.query).toContain(required);
    }
    expect(exact?.objective).toMatch(/supplier|specification/i);
    expect(exact?.reason.length).toBeGreaterThan(5);
  });

  it("generates terminology, standard, manufacturer, distributor, regional and catalogue intents", () => {
    const plan = buildResearchPlan(item, context);
    const categories = new Set(plan.queries.map((query) => query.category));
    expect(categories.has("COMMON_TERMINOLOGY")).toBe(true);
    expect(categories.has("TECHNICAL_STANDARD")).toBe(true);
    expect(categories.has("MANUFACTURER")).toBe(true);
    expect(categories.has("DISTRIBUTOR")).toBe(true);
    expect(categories.has("REGIONAL")).toBe(true);
    expect(categories.has("CATALOGUE")).toBe(true);
    expect(plan.queries.some((query) => /pdf|catalog/i.test(query.query))).toBe(true);
    expect(plan.queries.some((query) => /Dubai|UAE|Sharjah/i.test(query.query))).toBe(true);
  });

  it("uses common abbreviations and metric conversion only when they add a purpose", () => {
    const plan = buildResearchPlan(
      { ...item, description: "LR elbow 6in CS WPB", size: "6in", material: "CS", standard: "A234" },
      context,
    );
    expect(plan.queries.some((query) => query.category === "COMMON_TERMINOLOGY")).toBe(true);
    expect(plan.queries.some((query) => /152\.4mm|152mm|6in/i.test(query.query))).toBe(true);
    expect(plan.queries.length).toBeLessThanOrEqual(40);
  });

  it("records missing specifications as unknown instead of inventing values", () => {
    const plan = buildResearchPlan(
      {
        ...item,
        description: "Gate valve",
        category: "Valves",
        size: null,
        material: null,
        grade: null,
        pressureRating: null,
        schedule: null,
        standard: null,
        missingFields: JSON.stringify(["Size", "Pressure rating", "Body material"]),
      },
      context,
    );
    expect(plan.product.unknownSpecifications).toEqual(expect.arrayContaining(["Size", "Pressure rating"]));
    expect(plan.product.material).toBeNull();
    expect(plan.notes.join(" ")).toMatch(/gaps, not assumptions/i);
  });

  it("generates bounded follow-up searches from an evidence gap and avoids duplicates", () => {
    const plan = buildResearchPlan(item, context);
    const followups = planFollowUpQueries({
      item,
      plan,
      gaps: [{ domain: "gulf-fittings.example", supplierName: "Gulf Fittings", missing: ["Pressure rating"], reason: "Catalogue did not state the pressure class." }],
      existingQueries: plan.queries.map((query) => query.query),
      iteration: 2,
    });
    expect(followups.length).toBeGreaterThan(0);
    expect(followups.length).toBeLessThanOrEqual(6);
    expect(followups.every((query) => query.category === "FOLLOW_UP" || query.category === "CATALOGUE")).toBe(true);
    expect(followups.some((query) => query.query.startsWith("site:gulf-fittings.example"))).toBe(true);
    expect(followups.some((query) => /pressure rating/i.test(query.objective))).toBe(true);
    expect(new Set(followups.map((query) => query.query.toLowerCase())).size).toBe(followups.length);
  });

  it("bounds overlong extracted text instead of failing plan validation", () => {
    const long = buildResearchPlan(
      {
        ...item,
        description: `Long radius elbow ${"carbon steel ".repeat(30)}`.trim(),
        material: "Carbon Steel".repeat(20),
      },
      context,
    );
    expect(ResearchPlanSchema.safeParse(long).success).toBe(true);
    expect(long.product.productName.length).toBeLessThanOrEqual(240);
    expect(long.queries.every((query) => query.productTarget.length <= 160)).toBe(true);
  });

  it("adds an Arabic query for Gulf delivery locations but not for unrelated markets", () => {
    const gulf = buildResearchPlan(item, { ...context, location: "UAE", deliveryLocation: "Dubai, UAE" });
    expect(gulf.queries.some((query) => /[\u0600-\u06FF]/.test(query.query))).toBe(true);

    const europe = buildResearchPlan(
      { ...item, enquiry: { deliveryLocation: "Berlin, Germany" } },
      { ...context, location: "Germany", deliveryLocation: "Berlin, Germany" },
    );
    expect(europe.queries.some((query) => /[\u0600-\u06FF]/.test(query.query))).toBe(false);
  });

  it("does not treat a service line as a product to research", () => {
    expect(() => buildResearchPlan({ ...item, description: "Hydrotest service for pipe spools" }, context)).toThrow(/service/i);
  });

  it("searches exact OEM and old part numbers before generic spare-family queries", () => {
    const plan = buildResearchPlan(
      {
        ...item,
        description: "CPU board for 2350A controller",
        category: "Industrial Spares",
        brand: "Daniel Measurement and Controls",
        industrialSpecJson: JSON.stringify({
          version: 1,
          category: "Industrial Spares",
          attributes: {
            manufacturer: "Daniel Measurement and Controls",
            partNumber: "2-3-0700-755",
            oldPartNumber: "3-2350-090",
            model: "2350A",
            compatibleEquipment: "Gas chromatograph",
          },
          missingRequired: [],
          missingOptional: [],
          confidence: {},
          source: "EXTRACTED",
        }),
        extractedJson: JSON.stringify({ otherSpecs: { equipmentReference: "GC-12901" } }),
      },
      context,
    );
    const early = plan.queries.slice(0, 5).map((query) => query.query).join("\n");
    expect(early).toContain("2-3-0700-755");
    expect(early).toContain("3-2350-090");
    expect(early).toContain("Daniel Measurement and Controls");
    expect(plan.queries.some((query) => query.query.includes("2-3-0700-755") && query.query.includes("3-2350-090"))).toBe(true);
    expect(plan.product.equipmentReference).toBe("GC-12901");
  });

  it("keeps both current and old manufacturer part numbers through every follow-up iteration", () => {
    const spare = {
      ...item,
      description: "CPU board for 2350A controller",
      category: "Industrial Spares",
      brand: "Daniel Measurement and Controls",
      size: null,
      material: null,
      grade: null,
      pressureRating: null,
      schedule: null,
      standard: null,
      industrialSpecJson: JSON.stringify({
        version: 1,
        category: "Industrial Spares",
        attributes: {
          manufacturer: "Daniel Measurement and Controls",
          partNumber: "2-3-0700-755",
          oldPartNumber: "3-2350-090",
          model: "2350A",
          compatibleEquipment: "Gas chromatograph",
        },
        missingRequired: [],
        missingOptional: [],
        confidence: {},
        source: "EXTRACTED",
      }),
      extractedJson: JSON.stringify({ otherSpecs: { equipmentReference: "GC-12901" } }),
    };
    const plan = buildResearchPlan(spare, context);
    const initial = plan.queries.map((query) => query.query);
    expect(initial.some((query) => query.includes("2-3-0700-755") && query.includes("3-2350-090"))).toBe(true);

    // Each round has a fresh evidence gap, so its follow-up queries are new.
    // Both manufacturer identities must still be present in every one.
    const existing = [...initial];
    for (let iteration = 1; iteration <= 3; iteration += 1) {
      const followUps = planFollowUpQueries({
        item: spare,
        plan,
        gaps: [
          {
            domain: `supplier-${iteration}.example`,
            missing: ["model", "compatible equipment"],
            reason: `Evidence gap found in round ${iteration}.`,
          },
        ],
        existingQueries: existing,
        iteration,
      });
      expect(followUps.length).toBeGreaterThan(0);
      for (const query of followUps) {
        expect(query.query).toContain("2-3-0700-755");
        expect(query.query).toContain("3-2350-090");
      }
      existing.push(...followUps.map((query) => query.query));
    }
  });
});
