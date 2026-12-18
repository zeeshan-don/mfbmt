import { describe, expect, it } from "vitest";
import { supplierSourcePurpose } from "../src/lib/sourcing/sourcePurpose";

describe("supplier source purpose", () => {
  it.each([
    ["https://northfield-utility.example/documents/blind-flanges.pdf", "Northfield utility invites sealed bids for A350 LF2 Class 150 blind flanges. Tender No. F-13. Bidders shall submit bid security.", "BUYER"],
    ["https://northfield-utility.example/tender-notices/2026/pipe.pdf", "ASTM A333 grade 6 seamless pipe size 6 inches", "BUYER"],
    ["https://gas-grid.example/vendor-registration", "Vendor qualification form for seamless pipe and forged fittings", "BUYER"],
    ["https://gas-grid.example/news/contract-note", "Bid award notice: tender number AR-188; 3 Inch ASTM A352 LCB gate valves", "BUYER"],
    ["https://gas-grid.example/tenders/pipe.pdf", "ASTM A333 grade 6 pipe, contact the operations office", "REVIEW"],
    ["https://northfield-utility.example/products/blind-flanges", "We supply A350 LF2 Class 150 blind flanges. Request a quote for your next tender.", "OTHER"],
    ["https://regional-stockist.example/catalog/industrial-valves.pdf", "Gate valves API 600. Support for procurement teams and tenders; request a quote.", "OTHER"],
  ] as const)("classifies source purpose for %s", (url, rawText, expected) => {
    expect(supplierSourcePurpose(url, rawText)).toBe(expected);
  });
});
