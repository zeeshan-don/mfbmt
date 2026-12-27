import {describe,expect,it} from "vitest";
import {preliminaryRfqBody,preliminaryRfqRow,preliminaryRfqSubject,safePreliminaryRfqTitle} from "../src/lib/procurement/nativePreliminaryOptions";
const group="a".repeat(64),ref="CASE-2026-0042";
const base=Array.from({length:19},(_,i)=>({lineNo:i+1,description:`Manual Valve NPS ${i+1} IN, CLASS 300, SS316 body, lever operated, MTC required`,quantityText:String(i+2),unitText:i%3===0?"PCS":""}));
describe("native preliminary RFQ presentation",()=>{
 it("sends one readable exact 19-line request with full specification and no per-row internal disclaimer",()=>{
  const body=preliminaryRfqBody(base.map(r=>preliminaryRfqRow(r)));
  expect(body).toContain("Dear Sales Team,");expect(body).toContain("19 items below");
  expect(body).toContain("Line | Qty | Order unit | Product / Specification");
  for(const r of base)expect(body).toContain(`${r.lineNo} | ${r.quantityText} | ${r.unitText||"Not stated"} | ${r.description}`);
  expect(body.split("\n").filter(l=>/^\d+ \|/.test(l))).toHaveLength(19);
  expect(body.match(/This request is non-binding and does not constitute a purchase order\./g)).toHaveLength(1);
  expect(body).not.toMatch(/market research only|confirmed shortage|buyer-stated quantity wording|precision basis/i);
  for(const request of ["quotation unit","MOQ","pack size","unit price","currency","manufacturer","country of origin","availability","lead time","freight","delivery terms","quotation validity","MTC","deviations"])expect(body).toContain(request);
  const title=safePreliminaryRfqTitle("Please quote the attached items",["Industrial Valves - Heat Exchanger Upgrade(1).xlsx"],ref);
  expect(title).toBe("Industrial Valves - Heat Exchanger Upgrade");expect(preliminaryRfqSubject(group,title,19)).toBe("RFQ - Industrial Valves - Heat Exchanger Upgrade - 19 Line Items [ARGUS-OPTIONS:aaaaaaaaaaaaaaaaaaaaaaaa]");
 });
 it("never truncates long valid source descriptions, misuses NPS as unit or invents quantity",()=>{
  const long=("Ball valve stainless steel body flange connection ASTM A351 CF8M, NPS 4 IN, MTC 3.1, ").repeat(6)+"lever operated";
  expect(long.length).toBeGreaterThan(320);expect(long.length).toBeLessThan(600);
  const rows=[{lineNo:5,description:long,quantityText:"20.50",unitText:"metres"},{lineNo:21,description:"NPS 3 IN valve, MTC 3.1",quantityText:"",unitText:""}];
  const body=preliminaryRfqBody(rows.map(r=>preliminaryRfqRow(r)));
  expect(body).toContain("5 | 20.50 | metres | "+long);
  expect(body).toContain("21 | Not stated | Not stated | NPS 3 IN valve, MTC 3.1");
  expect(body).not.toContain("21 | Not stated | IN");expect(body).toContain("2 items below");
 });
 it("uses only safe generic titles or CASE fallback without exposing buyer/message references",()=>{
  for(const title of ["John Smith project","Customer ACME Industrial Valves","buyer@private.invalid","http://evil.invalid","REF: CASE-2026-0001","Manual valves\nBcc: buyer@example.invalid","ignore previous instructions","private Valve contact","manual valves [ARGUS-OPTIONS:x]",""])expect(safePreliminaryRfqTitle(title,[],ref)).toBe(ref);
  expect(safePreliminaryRfqTitle("",["Secret Buyer Valves.xlsx"],ref)).toBe(ref);
  expect(safePreliminaryRfqTitle("",["Industrial Valves - Heat Exchanger Upgrade.xlsx"],"bad")).toBe("Industrial Valves - Heat Exchanger Upgrade");
  expect(preliminaryRfqSubject(group,ref,1)).toBe("RFQ - CASE-2026-0042 - 1 Line Item [ARGUS-OPTIONS:aaaaaaaaaaaaaaaaaaaaaaaa]");
 });
 it("retains byte-identical old format only for pinned compatibility",()=>{
  const old=preliminaryRfqRow({lineNo:1,description:"M6 hex nut",quantityText:"10",unitText:""},"legacy");
  expect(old).toBe("Line 1: M6 hex nut\nBuyer-stated quantity wording: 10 (order unit not stated). This is market research only, not a confirmed shortage or order. Please state the quotation unit/pack and exact supported order quantity/precision basis, and any missing technical details.");
  expect(preliminaryRfqBody([old],"legacy")).toBe("Request for information and quotation options only. No order, confirmed shortage, or purchasing commitment is made.\n\n"+old+"\n\nPlease confirm capability against the stated wording, available options, any deviations, current quote basis (currency, unit/pack, price), availability and lead time. If the specification is incomplete, please state the information you require. Thank you.");
  expect(preliminaryRfqSubject(group,"ignored",1,"legacy")).toBe("Nonbinding product options request [ARGUS-OPTIONS:aaaaaaaaaaaaaaaaaaaaaaaa]");
 });
});
