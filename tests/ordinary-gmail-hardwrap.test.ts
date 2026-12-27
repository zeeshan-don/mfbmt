import fs from "node:fs";
import path from "node:path";
import {describe,expect,it} from "vitest";
import {simpleParser} from "mailparser";
import {parseOrdinaryQuote,ordinaryDataRowStarts} from "../src/lib/procurement/ordinaryMail";

// Exact plain-text body of the controlled Gmail reply 1a2a8312f8d88c40 (CASE-2026-0002), hard-wrapped by Gmail.
const wrapped=[
 "Quotation: QA-SUP-CASE-2026-0002",
 "Revision: 1",
 "Deliver to: Argus QA Warehouse",
 "Payment terms: NET 30",
 "Valid until: 2026-12-31",
 "Freight: included in unit price",
 "Duty: included in unit price",
 "Tax: 0%",
 "Lead time basis: calendar days from receipt of PO",
 "Line | Description | SKU | Specification | Qty | Unit | Available qty",
 "| MOQ | Pack size | Unit price | Currency | Lead time (days) |",
 "Deviations",
 "1 | M6 hex nut DIN 934 zinc-plated steel | QA-M6-DIN934-SELLER | M6",
 "hex nut DIN 934 zinc-plated steel | 10 | PCS | 50 | 1 | 1 | 1.90 | AED",
 "| 3 | none",
 "",
].join("\r\n");
const header="Line | Description | SKU | Specification | Qty | Unit | Available qty | MOQ | Pack size | Unit price | Currency | Lead time (days) | Deviations";
const labels=wrapped.split("\r\n").slice(0,9).join("\n");
const row1="1 | M6 hex nut DIN 934 zinc-plated steel | QA-M6-DIN934-SELLER | M6 hex nut DIN 934 zinc-plated steel | 10 | PCS | 50 | 1 | 1 | 1.90 | AED | 3 | none";
const row2="2 | M8 hex nut DIN 934 zinc-plated steel | QA-M8-DIN934-SELLER | M8 hex nut DIN 934 zinc-plated steel | 20 | PCS | 80 | 1 | 1 | 2.40 | AED | 4 | none";
const unwrapped=[labels,header,row1].join("\n");
const ctx=(body:string)=>({org:"fixture-org",sender:"zeesh.in.store@gmail.com",rfqRef:"CASE-2026-0002",threadRef:"3171dc24a5fad39849c001e1d48416c3",at:new Date("2026-12-24T13:15:15Z"),body});
const parse=(body:string)=>parseOrdinaryQuote(ctx(body),undefined,"a".repeat(64));

describe("ordinary firm quote: Gmail plain-text hard wrap",()=>{
 it("accepts the exact captured Gmail-wrapped reply and binds the data row to its physical start line",async()=>{
  const eml=path.join(process.cwd(),"tmp-verify","ae2-final-verify","reply-1a2a8312f8d88c40.eml");
  if(fs.existsSync(eml)){
   const mail=await simpleParser(fs.readFileSync(eml),{skipHtmlToText:true,skipTextToHtml:true});
   expect((mail.text??"").replace(/\r\n/g,"\n").trim()).toBe(wrapped.replace(/\r\n/g,"\n").trim());
   expect(parse(mail.text??"")?.lines[0]).toMatchObject({lineNo:1,sellerSku:"QA-M6-DIN934-SELLER",unitPrice:"1.90",currency:"AED",quantity:10,available:50,leadDays:3});
  }
  const got=parse(wrapped);
  expect(got).not.toBeNull();
  expect(got?.lines).toHaveLength(1);
  expect(got?.lines[0]).toMatchObject({lineNo:1,wording:"M6 hex nut DIN 934 zinc-plated steel",sellerSku:"QA-M6-DIN934-SELLER",unitPrice:"1.90",currency:"AED",leadDays:3,deviations:"NONE"});
  expect(got?.paymentTerms).toBe("NET 30");
  expect(parse(unwrapped)?.lines).toEqual(got?.lines);
  expect(ordinaryDataRowStarts(wrapped)).toEqual([13]);
  expect(ordinaryDataRowStarts(unwrapped)).toEqual([11]);
 });
 it("accepts multi-item tables whose rows wrap mid-cell and beside delimiters",()=>{
  const body=[labels,header,
   "1 | M6 hex nut DIN 934 zinc-plated steel | QA-M6-DIN934-SELLER | M6 hex nut DIN 934",
   "zinc-plated steel | 10 | PCS | 50 | 1 | 1 | 1.90 | AED | 3 | none",
   "2 | M8 hex nut DIN 934 zinc-plated steel | QA-M8-DIN934-SELLER | M8 hex nut DIN 934 zinc-plated steel | 20 | PCS | 80 | 1 | 1 | 2.40 |",
   "AED | 4 | none"].join("\n");
  const got=parse(body);
  expect(got?.lines.map(l=>[l.lineNo,l.sellerSku,l.unitPrice,l.leadDays])).toEqual([[1,"QA-M6-DIN934-SELLER","1.90",3],[2,"QA-M8-DIN934-SELLER","2.40",4]]);
  expect(ordinaryDataRowStarts(body)).toEqual([11,13]);
  expect(parse([labels,header,row1,row2].join("\n"))?.lines).toEqual(got?.lines);
 });
 it.each([
  ["greeting before the quote","Hello Procurement,\n"+wrapped],
  ["signature after the table",wrapped+"\nKind regards,\nSales Team"],
  ["total line after the table",wrapped+"\nTotal: AED 19.00"],
  ["extra prose after the table",wrapped+"\nSubject to availability"],
  ["quoted reply history",wrapped+"\nOn Thu, 24 Dec 2026, Procurement wrote:\n> Please confirm"],
  ["quoted table line",wrapped.replace("\n| 3 | none","\n> | 3 | none")],
  ["missing column",wrapped.replace("| 1 | 1 | 1.90","| 1 | 1.90")],
  ["extra column",wrapped.replace("| 3 | none","| 3 | none | extra")],
  ["altered header name",wrapped.replace("Available qty","Available")],
  ["invalid tax",wrapped.replace("Tax: 0%","Tax: 5%")],
  ["qualified freight",wrapped.replace("Freight: included in unit price","Freight: extra")],
  ["deviation stated",wrapped.replace("| 3 | none","| 3 | material differs")],
  ["unaccounted commercial condition",unwrapped+"\nOnly if ordered today"],
 ])("still rejects %s",(_name,body)=>{expect(parse(body)).toBeNull();});
});
