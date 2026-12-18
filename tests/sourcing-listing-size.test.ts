import { describe, expect, it } from "vitest";
import { extractListingSize, extractSpecsFromText } from "../src/lib/sourcing/extract";

describe("supplier catalogue size extraction", () => {
  it.each([
    "A350 LF2 blind flanges. Mill certification EN 10204/3.1",
    "Weld neck flange CE marking 2014/68/EU and 2015/11 reference",
    "Pipe catalogue dated 1/16; ASTM A333 seamless",
    "Blind flange 1/16 gasket tolerance",
    "Weld neck flange bolt hole 16 mm",
    "Flange 16 mm bolt holes",
    "Gate valves 2015 in stock",
  ])("does not treat technical references, dates, or non-nominal measurements as size: %s", (text) => {
    expect(extractSpecsFromText(text).size).toBeNull();
  });

  it.each([
    ["ASTM A333 seamless pipe NPS 6, tested under EN 10204/3.1", "6"],
    ["DN150 ASME B16.9 reducing tee", "DN 150"],
    ["Gate valve nominal size: 3 Inches", "3 Inches"],
    ["ASTM A350 LF2 weld neck flange 1-1/2 inch", "1-1/2 inch"],
    ["1/2 inch stainless steel gate valve", "1/2 inch"],
    ["1/2 weld neck flange", "1/2"],
    ["Weld neck flange SKU NPS-3", "3"],
    ["Class 300 socket weld flanges NPS 1/2 to 3 in", "1/2"],
    ["Valve body shell diameter 8 inch; size: 3 inch", "3 inch"],
    ["Heavy hex nut 20 mm for steel connections", "20 mm"],
  ])("preserves declared nominal and clear product sizes: %s", (text, size) => {
    expect(extractListingSize(text)).toBe(size);
  });

  it("does not choose one of two conflicting same-priority catalogue sizes", () => {
    expect(extractListingSize("Gate valves catalogue: NPS 3, NPS 4")).toBeNull();
  });
});
