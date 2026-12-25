import { describe,expect,it } from "vitest";
import { parseSupplierReply } from "../src/lib/unattended/extract";
import { nativeOfferQuantityIssue } from "../src/lib/unattended/native-offer-quantity";
describe("native quote volume and price denomination",()=>{
  const now=new Date("2026-12-20T12:00:00Z");
  const source=async (terms:string)=>{
    const parsed=await parseSupplierReply({now,body:"Dear Procurement,\n"+["Line 1","DIN 933 hex bolt",terms,"lead time: 2 days","valid until 2026-12-30"].join(" | ")});
    expect(parsed.rows).toHaveLength(1);
    return nativeOfferQuantityIssue(parsed.rows[0],{requestedQty:2,unit:"EA"});
  };
  for(const [label,terms,ok] of [
    ["extra stock is not a quantity mismatch","2 pcs | AED 9 per pc delivered | available 3 pcs",true],
    ["wrong quoted volume","3 pcs | AED 9 per pc delivered | available 3 pcs",false],
    ["capacity is not price scope","AED 9 per pc delivered | available 3 pcs",false],
    ["mismatched unit","2 sets | AED 9 per set delivered | available 2 sets",false],
    ["different price denominator","2 pcs | AED 9 per box delivered | available 2 pcs",false],
    ["price per hundred","2 pcs | AED 9 per 100 pcs delivered | available 2 pcs",false],
    ["insufficient stock","2 pcs | AED 9 per pc delivered | available 1 pcs",false],
    ["minimum three","2 pcs | AED 9 per pc delivered | available 6 pcs | MOQ: 3",false],
    ["mandatory pack three","2 pcs | AED 9 per pc delivered | available 6 pcs | Pack size: 3",false],
    ["two fits mandatory pack two","2 pcs | AED 9 per pc delivered | available 6 pcs | Pack size: 2",true],
  ] as const) it(label,async()=>expect((await source(terms))===null).toBe(ok));
});
