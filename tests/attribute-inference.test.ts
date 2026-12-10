import { describe, expect, it } from "vitest";
import { attributeKeyForMissingLabel, filterSupportedInferences } from "../src/lib/ai/attributeInference";

describe("LLM attribute inference filtering", () => {
  it("maps missing labels to schema keys", () => {
    expect(attributeKeyForMissingLabel("Flange type")).toBe("flangeType");
    expect(attributeKeyForMissingLabel("End connection")).toBe("endConnection");
    expect(attributeKeyForMissingLabel("Outside diameter")).toBe("outsideDiameter");
    expect(attributeKeyForMissingLabel("Unknown field")).toBeNull();
  });

  it("keeps only supported, high-confidence attributes", () => {
    const input = {
      index: 0,
      description: "WN FLG, CL 150, RF, ASME B16.5, A350-GR.LF2 CL1",
      category: "Flanges",
      missingFields: ["Flange type", "Operation type"],
      knownAttributes: { pressureClass: "CL 150" },
    };
    const kept = filterSupportedInferences(input, {
      items: [
        {
          index: 0,
          attributes: [
            { key: "flangeType", value: "Weld neck", evidenceQuote: "WN FLG", confidence: 0.98 },
            { key: "operation", value: "Handwheel", evidenceQuote: "handwheel", confidence: 0.99 },
            { key: "flangeType", value: "Blind", evidenceQuote: "blind", confidence: 0.95 },
          ],
        },
      ],
    });
    expect(kept).toEqual([{ key: "flangeType", value: "Weld neck", evidenceQuote: "WN FLG", confidence: 0.98 }]);
  });

  it("rejects low-confidence or unsupported quotes", () => {
    const input = {
      index: 1,
      description: "EL-90, LR, BE, ASME B16.9, A420-WPL6, SMLS, S-40",
      category: "Fittings",
      missingFields: ["Fitting type", "Connection type"],
      knownAttributes: {},
    };
    const kept = filterSupportedInferences(input, {
      items: [
        {
          index: 1,
          attributes: [
            { key: "fittingType", value: "Elbow", evidenceQuote: "EL-90", confidence: 0.7 },
            { key: "connection", value: "Butt weld", evidenceQuote: "socket weld", confidence: 0.99 },
          ],
        },
      ],
    });
    expect(kept).toEqual([]);
  });
});