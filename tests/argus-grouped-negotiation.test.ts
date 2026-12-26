import { proveAmendedPrice } from "../src/lib/unattended/company-amendment-price-proof";
import { parseSupplierReply } from "../src/lib/unattended/extract";
import { tableQuoteBasis, textQuoteBasis } from "../src/lib/unattended/quoted-quantity-basis";



import { verifiedMailboxReceiptTime } from "../src/lib/email/verified-receipt-time";
import {expect, it} from "vitest";











const initial = new Date("2026-12-21T06:00:00Z");
const atMinute = (minute: number) => new Date(initial.getTime() + minute * 60_000);


it("does not treat availability, pack, MOQ or an implied unit as the quoted volume", () => {
  expect(textQuoteBasis("Line 1 | available 11 pcs | MOQ 11 pcs | pack 11 pcs | AED 4").quoted).toBeNull();
  expect(textQuoteBasis("Line 1 | Quoted quantity: 11 pcs | AED 4").quoted).toEqual({ quantity: 11, unit: "pcs" });
  expect(textQuoteBasis("Line 1 | Quoted quantity: 11 pcs | 10 pcs | AED 4").contradictory).toBe(true);
  expect(tableQuoteBasis(["Line","Stock Qty","UOM"],["1","11","pcs"]).quoted).toBeNull();
  expect(tableQuoteBasis(["Line","Quoted quantity","UOM"],["1","11","pcs"]).quoted).toEqual({ quantity:11,unit:"pcs" });
  expect(tableQuoteBasis(["Line","Quoted quantity"],["1","11"]).contradictory).toBe(true);
});

it("rejects a delayed 11-piece original when the revised aggregate is 10, even with 11 still available", async () => {
  const when = new Date("2026-01-03T00:00:00Z");
  const {rows:[original]} = await parseSupplierReply({ now:when,body:"Line 1 | SKU L1 | Widget | 11 pcs | AED 4 per pc delivered | available 11 pcs" });
  const changed = {id:"amend-2",quantity:10,unit:"pcs",sentAt:when.getTime()-60000,rfc:"<amend-2@fixture.example>"};
  expect(proveAmendedPrice(changed,original,{lineNo:1,lineRef:"L1"},when,when.toISOString(),null)).toBeNull();
  expect(proveAmendedPrice(changed,original,{lineNo:1,lineRef:"L1"},when,when.toISOString(),changed.rfc)).toBeNull();
  for (const [basis, quantity, expected] of [
    ["Quoted quantity: 1,250 pcs",1250,null], ["Quoted quantity:11 pcs",10,null],
    ["Quoted quantity:??",10,null], ["Quoted quantity:10 pcs",10,"QUOTED_QUANTITY"], ["",10,"EXACT_REPLY_TO"],
  ] as const) {
    const {rows:[row]} = await parseSupplierReply({ now:when, body:"Line 1 | SKU L1 | Widget | "+basis+" | AED 4 per pc delivered | available 2000 pcs" });
    expect(proveAmendedPrice({...changed,quantity},row,{lineNo:1,lineRef:"L1"},when,when.toISOString(),changed.rfc)?.kind ?? null,basis).toBe(expected);
  }
  expect(tableQuoteBasis(["Quoted quantity","UOM"],["1,250","pcs"]).contradictory).toBe(true);
  expect(tableQuoteBasis(["Available quantity","UOM"],["11","pcs"]).capacity).toEqual({quantity:11,unit:"pcs"});
  expect(tableQuoteBasis(["Available quantity","UOM"],["11",""]).capacity).toBeNull();
});

it("uses only bounded native provider receipt timestamps, never a sender Date or a local fallback", () => {
  const observed = new Date("2026-12-21T10:00:00Z");
  const valid = new Date("2026-12-21T09:59:00Z");
  expect(verifiedMailboxReceiptTime("GMAIL", String(valid.getTime()), observed)).toEqual(valid);
  expect(verifiedMailboxReceiptTime("MICROSOFT365", "2026-12-21T09:59:00.0000000Z", observed)).toEqual(valid);
  for (const value of [undefined, "Mon, 21 Dec 2026 09:59:00 GMT", "2026-02-30T01:00:00Z", "2026-12-22T01:00:00Z"])
    expect(verifiedMailboxReceiptTime("MICROSOFT365", value, observed)).toBeUndefined();
  for (const value of [undefined, "NaN", String(valid.getTime()/1000), String(observed.getTime()+1)])
    expect(verifiedMailboxReceiptTime("GMAIL", value, observed)).toBeUndefined();
});





