import { describe, expect, it } from "vitest";
import { offeredSpecMismatch } from "../src/lib/unattended/discovery";

describe("unattended valve pressure qualification", () => {
  const requested = {
    description: "GATE FLG 150LBS API 600 ASTM A351 CF3M",
    pressureRating: "CLASS 150",
    grade: null, material: null, size: null, standard: null,
  };

  it("disqualifies a catalogue showing only an explicitly wrong pressure class", async () => {
    await expect(offeredSpecMismatch(requested, {}, "Forged gate valve, Class 600")).resolves.toMatch(/pressure class differs/i);
  });

  it("does not disqualify a matching Class 600 catalogue or ambiguous family-wide catalogue on pressure alone", async () => {
    await expect(offeredSpecMismatch({ ...requested, description: "GATE FLG 600LBS", pressureRating: "600 LBS" }, {},
      "Gate valve, ASME B16.34 Class 600")).resolves.toBeNull();
    await expect(offeredSpecMismatch(requested, {}, "Gate valve catalogue, Class 150 or 600")).resolves.toBeNull();
  });
});

describe("unattended valve design and flange interface qualification", () => {
  const route0003 = {
    description: "GATE FLG, 150LBS, API 602, ASTM A351 CF3M, AS PER ASME B16.5",
    pressureRating: "CLASS150",
    grade: null, material: null, size: null, standard: "API 602",
  };

  it("requires B16.5 from the exact 0003 workbook shape in addition to typed valve design", async () => {
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M, ASME B16.5 flanged ends")).resolves.toBeNull();
    await expect(offeredSpecMismatch(route0003, { standard: "API 602" },
      "API 602 gate valve, Class 150, ASTM A351 CF3M, ASME B16.47 flanged ends")).resolves.toMatch(/flange interface standard conflicts/i);
  });

  it("does not mistake an ASME B16.34 valve design or mixed interface catalogue for an exact B16.5 connection", async () => {
    const b1634 = { ...route0003, standard: "ASME B16.34" };
    await expect(offeredSpecMismatch(b1634, { standard: "ASME B16.34" },
      "ASME B16.34 gate valve Class 150")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
    await expect(offeredSpecMismatch(b1634, { standard: "ASME B16.34" },
      "ASME B16.34 gate valve Class 150. Connections B16.5 and B16.47.")).resolves.toMatch(/catalogue lead; the requested valve flange interface/i);
  });
});