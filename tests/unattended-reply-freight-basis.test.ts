import { describe, expect, it } from "vitest";
import { parseSupplierReply } from "../src/lib/unattended/extract";

const now = new Date("2026-12-19T10:00:00Z");
const parse = (body: string, bodyHtml?: string) => parseSupplierReply({ body, bodyHtml, now });
const row = (line: number, pricing: string) => `Line ${line} | Gate valve | ${pricing}`;

describe("supplier-stated freight basis", () => {
  it("does not turn an unstated basis or a buyer request into a delivered quote", async () => {
    const plain = row(1, "AED 125 per pc");
    for (const body of [plain, "Please quote delivered price.\n\n" + plain, plain + "\n\nOn Friday, Buyer wrote:\nAll prices must include delivery"]) {
      expect(await parse(body)).toMatchObject({ rows: [{ lineNo: 1, priceBasis: "UNKNOWN", unitPrice: 125 }] });
    }
  });

  it("does not count negated or tentative trade terms as evidence", async () => {
    for (const terms of ["not DDP", "DAP terms to be confirmed", "not EXW", "not delivered"]) {
      expect(await parse(row(1, "AED 125 per pc; " + terms)))
        .toMatchObject({ rows: [{ lineNo: 1, priceBasis: "UNKNOWN", unitPrice: 125 }] });
    }
  });

  it("keeps explicit delivered and included wording", async () => {
    const body = [row(1, "AED 125 per pc delivered"), row(2, "AED 175 per pc; delivery included")].join("\n");
    expect(await parse(body)).toMatchObject({
      rows: [{ lineNo: 1, priceBasis: "DELIVERED" }, { lineNo: 2, priceBasis: "DELIVERED" }],
    });
  });

  it("keeps a shipment freight amount on the explicitly ex-works line only", async () => {
    const body = [
      row(1, "AED 125 per pc EXW; freight AED 55 per shipment"),
      row(2, "AED 175 per pc; freight extra"),
      row(3, "AED 200 per pc"),
    ].join("\n");
    expect(await parse(body)).toMatchObject({ rows: [
      { lineNo: 1, priceBasis: "EX_WORKS", freightPerShipment: 55 },
      { lineNo: 2, priceBasis: "EX_WORKS", freightPerShipment: null },
      { lineNo: 3, priceBasis: "UNKNOWN", freightPerShipment: null },
    ] });
  });

  it("keeps valid quote-wide conditions from the supplier", async () => {
    const body = [
      "Price basis: EXW",
      "Freight per shipment: AED 35",
      "",
      row(1, "AED 125 per pc"),
      row(2, "AED 175 per pc"),
    ].join("\n");
    expect(await parse(body)).toMatchObject({ rows: [
      { lineNo: 1, priceBasis: "EX_WORKS", freightPerShipment: 35 },
      { lineNo: 2, priceBasis: "EX_WORKS", freightPerShipment: 35 },
    ] });
  });

  it("holds a price with genuinely conflicting delivery basis", async () => {
    const result = await parse(row(1, "AED 125 per pc delivered | Freight excluded"));
    expect(result).toMatchObject({ rows: [{ lineNo: 1, priceBasis: "UNKNOWN" }] });
  });

  it("does not mistake an HTML price-basis column for the unit price or leak across rows", async () => {
    const html = `<table><tr><th>Line</th><th>Description</th><th>Unit price</th><th>Currency</th>
      <th>Price basis</th><th>Freight per shipment</th><th>Notes</th></tr>
      <tr><td>1</td><td>Gate valve</td><td>125</td><td>AED</td><td>EXW</td><td>45</td><td></td></tr>
      <tr><td>2</td><td>Gate valve</td><td>175</td><td>AED</td><td></td><td></td><td></td></tr>
      <tr><td>3</td><td>Gate valve</td><td>200</td><td>AED</td><td></td><td></td><td>Shipping included</td></tr>
      </table>`;
    expect(await parse("", html)).toMatchObject({ rows: [
      { lineNo: 1, unitPrice: 125, priceBasis: "EX_WORKS", freightPerShipment: 45 },
      { lineNo: 2, unitPrice: 175, priceBasis: "UNKNOWN", freightPerShipment: null },
      { lineNo: 3, unitPrice: 200, priceBasis: "DELIVERED", freightPerShipment: null },
    ] });
  });

  it("accepts an explicit supplier table column for delivered unit price", async () => {
    const html = `<table><tr><th>Line</th><th>Description</th><th>Delivered unit price</th><th>Currency</th></tr>
      <tr><td>1</td><td>Gate valve</td><td>125</td><td>AED</td></tr></table>`;
    expect(await parse("", html)).toMatchObject({ rows: [{ lineNo: 1, priceBasis: "DELIVERED" }] });
  });
});
