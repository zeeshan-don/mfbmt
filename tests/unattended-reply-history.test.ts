import { describe, expect, it } from "vitest";
import { parseInboundBody } from "../src/lib/email/inboundBody";
import { parseSupplierReply } from "../src/lib/unattended/extract";

const now = new Date("2026-12-19T10:00:00Z");
const history = [
  "Full revised quotation, all 2 items",
  "Valid until: 2026-12-31",
  "Lead time: 5 days",
  "",
  "Line 1 | Gate valve | AED 125",
  "",
  "Line 2 | Check valve | AED 160",
].join("\n");
const fresh = "Line 1 | Gate valve | AED 275";
const table = (line: number, price: number) => `<table><thead><tr>
<th>Line</th><th>Description</th><th>Unit price</th><th>Currency</th></tr></thead><tbody>
<tr><td>${line}</td><td>Gate valve</td><td>${price}</td><td>AED</td></tr></tbody></table>`;

describe("unattended supplier reply history", () => {
  it.each([
    "On Friday, Procurement wrote:",
    "On Friday, Procurement\n  <buyer@example.test> wrote:",
    "-----Original Message-----",
    "From: Procurement <buyer@example.test>\nSent: Friday 10:30\nTo: Supplier <sales@example.test>\nSubject: RFQ",
  ])("does not turn copied history into a new quote or revision: %s", async (marker) => {
    const body = `Thanks, we'll review and get back to you.\n\n${marker}\n\n${history}`;
    const result = await parseSupplierReply({ now, body });
    expect(result).toMatchObject({
      rows: [], replaceAll: false, declaredLineCount: null, currency: null, validityDate: null, leadTimeDays: null,
    });
    // Correlation callers still have access to the full original.
    expect((await parseInboundBody({ plain: body })).text).toContain(history);
  });

  it("never falls back to the original if the newest reply is empty", async () => {
    const body = `On Friday Procurement wrote:\n${history.split("\n").map((line) => `> ${line}`).join("\n")}`;
    expect(await parseSupplierReply({ now, body })).toMatchObject({ rows: [], replaceAll: false });
  });

  it("reads an ordinary reply and preserves new quotes before quoted history", async () => {
    const current = "Valid until: 2027-01-13\nLead time: 2 days\n\n" + fresh;
    for (const body of [current, `${current}\n\nOn Friday, Procurement wrote:\n${history}`]) {
      const result = await parseSupplierReply({ now, body });
      expect(result).toMatchObject({
        rows: [{ lineNo: 1, unitPrice: 275, currency: "AED", leadTimeDays: 2 }],
        replaceAll: false,
        validityDate: "2027-01-13T23:59:59.000Z",
      });
    }
  });

  it("retains a normal HTML table", async () => {
    const result = await parseSupplierReply({ now, body: "", bodyHtml: "<p>Here is my quote.</p>" + table(1, 275) });
    expect(result).toMatchObject({ rows: [{ lineNo: 1, unitPrice: 275, currency: "AED" }], replaceAll: false });
  });

  it.each([
    `<div class="gmail_quote"><p>Full revised quotation, all 2 items</p>${table(2, 160)}</div>`,
    `<blockquote type="cite"><p>Full revised quotation, all 2 items</p>${table(2, 160)}</blockquote>`,
    `<div id="divRplyFwdMsg"><p>From: Procurement</p></div><p>Full revised quotation, all 2 items</p>${table(2, 160)}`,
  ])("retains the new HTML table and drops provider-marked historical rows", async (quotedHtml) => {
    const result = await parseSupplierReply({
      now,
      // Some provider-generated text alternatives flatten the quoted content
      // without its HTML history marker.
      body: `Here is my quote.\n\n${history}`,
      bodyHtml: "<p>Here is my quote.</p>" + table(1, 275) + quotedHtml,
    });
    expect(result).toMatchObject({ rows: [{ lineNo: 1, unitPrice: 275 }], replaceAll: false, validityDate: null });
  });

  it("does not attach unscoped HTML tables when only a text history marker is available", async () => {
    const result = await parseSupplierReply({
      now, body: "",
      bodyHtml: `<p>Thanks, we'll review.</p><p>On Friday, Procurement wrote:</p><p>Full revised quotation</p>${table(2, 160)}`,
    });
    expect(result).toMatchObject({ rows: [], replaceAll: false });
  });
});
