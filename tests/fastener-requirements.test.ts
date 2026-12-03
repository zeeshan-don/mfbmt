import { describe, expect, it } from "vitest";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";
import {
  evaluateFastenerReadiness,
  relevantSpecFields,
  rfqClarifications,
  suggestFastenerValues,
  withConfirmedFields,
} from "../src/lib/fasteners/requirements";

// The customer's own wording for the M8 threaded rod acceptance case.
const ROD =
  "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH EG Finish";

function rod() {
  return parseFastenerSpec({ description: ROD });
}

describe("product-specific fastener requirements", () => {
  it("reads the M8 threaded rod without demanding pipe fields", () => {
    const spec = rod();
    expect(spec.type).toBe("THREADED_ROD");
    expect(spec.diameter).toBe("M8");
    expect(spec.threadSeries).toBe("METRIC_COARSE");
    expect(spec.lengthMm).toBe(3000);
    expect(spec.finish).toBe("ZINC_PLATED");
    expect(spec.material).toBeNull();
    expect(spec.propertyClass).toBeNull();

    const keys = relevantSpecFields(spec.type).map((field) => field.key);
    expect(keys).not.toContain("pressureRating");
    expect(keys).not.toContain("schedule");
  });

  it("allows a provisional quote and blocks the purchase until material and class are confirmed", () => {
    const readiness = evaluateFastenerReadiness(rod());
    expect(readiness.level).toBe("RFQ_WITH_CLARIFICATION");
    expect(readiness.canQuote).toBe(true);
    expect(readiness.purchaseBlocked).toBe(true);
    expect(readiness.purchaseMissing.map((field) => field.label)).toEqual([
      "Material",
      "Property class",
    ]);
    expect(readiness.quoteMissing).toHaveLength(0);
  });

  it("asks the supplier only for the product-specific unresolved details", () => {
    expect(rfqClarifications(rod())).toEqual([
      "Please confirm the material.",
      "Please confirm the property class.",
    ]);
    const complete = withConfirmedFields({
      spec: rod(),
      fields: { material: "MS", propertyClass: "4.8" },
      actor: { id: "user-1", name: "Aisha" },
      source: "CUSTOMER",
    });
    expect(rfqClarifications(complete)).toEqual([]);
  });

  it("does not demand a length for a hex nut", () => {
    const nut = parseFastenerSpec({
      description: "Hex nut ISO 4032 M10 zinc plated carbon steel class 8",
    });
    const readiness = evaluateFastenerReadiness(nut);
    expect(readiness.level).toBe("READY_FOR_RFQ");
    expect(relevantSpecFields(nut.type).map((field) => field.key)).not.toContain("lengthMm");
  });

  it("blocks a comparable quote when even the nominal size is unknown", () => {
    const readiness = evaluateFastenerReadiness(
      parseFastenerSpec({ description: "Threaded rod, zinc plated" }),
    );
    expect(readiness.level).toBe("CONFIRMATION_REQUIRED");
    expect(readiness.canQuote).toBe(false);
    expect(readiness.quoteMissing.map((field) => field.label)).toEqual(
      expect.arrayContaining(["Diameter", "Thread system"]),
    );
  });

  it("keeps suggestions out of the confirmed specification", () => {
    const spec = rod();
    const suggestions = suggestFastenerValues(spec);
    expect(suggestions.map((suggestion) => suggestion.field)).toEqual(
      expect.arrayContaining(["material", "propertyClass"]),
    );
    expect(evaluateFastenerReadiness(spec).purchaseBlocked).toBe(true);

    const confirmed = withConfirmedFields({
      spec,
      fields: { material: "MS", propertyClass: "4.8" },
      actor: { id: "user-1", name: "Aisha" },
      source: "CUSTOMER",
      note: "Customer confirmed material and class on the call.",
    });
    expect(confirmed.material).toBe("MS");
    expect(confirmed.propertyClass).toBe("4.8");
    expect(confirmed.provenance?.material).toMatchObject({
      status: "CONFIRMED",
      confirmedBy: "Aisha",
      source: "CUSTOMER",
      originalValue: null,
    });
    expect(confirmed.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "material", action: "CONFIRMED", actor: "Aisha" }),
      ]),
    );
    expect(evaluateFastenerReadiness(confirmed).level).toBe("READY_FOR_RFQ");
    expect(evaluateFastenerReadiness(confirmed).purchaseBlocked).toBe(false);
  });

  it("preserves the original extracted value through a later correction", () => {
    const spec = rod();
    const once = withConfirmedFields({
      spec,
      fields: { material: "MS" },
      actor: { id: "user-1", name: "Aisha" },
      source: "SUPPLIER",
    });
    const twice = withConfirmedFields({
      spec: once,
      fields: { material: "SS316" },
      actor: { id: "user-2", name: "Omar" },
      source: "CUSTOMER",
    });
    expect(twice.material).toBe("SS316");
    expect(twice.provenance?.material).toMatchObject({
      status: "CONFIRMED",
      originalValue: null,
      confirmedBy: "Omar",
      source: "CUSTOMER",
    });
    expect(twice.history?.map((entry) => entry.action)).toEqual(["CONFIRMED", "CORRECTED"]);
    expect(twice.history?.[1]).toMatchObject({ previousValue: "MS", value: "SS316" });
  });

  it("marks an accepted suggestion as confirmed by a person, not by the AI", () => {
    const confirmed = withConfirmedFields({
      spec: rod(),
      fields: { material: "Carbon steel" },
      actor: { id: "user-1", name: "Aisha" },
      source: "CUSTOMER",
      acceptedSuggestions: ["material"],
    });
    expect(confirmed.provenance?.material?.status).toBe("CONFIRMED");
    expect(confirmed.provenance?.material?.note).toMatch(/accepted/i);
    expect(confirmed.history?.[0]?.action).toBe("SUGGESTION_ACCEPTED");
  });
});
