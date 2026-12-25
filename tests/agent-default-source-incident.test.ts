import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { valveOperationFromLine } from "../src/lib/catalog/valveIntake";
import { deriveIntakePolicy, nativeIntakeEnabled, upgradedIntakePolicy } from "../src/lib/procurement/defaultIntakePolicy";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows, verifyProcurementRows } from "../src/lib/intake/procurementPacket";
import { boundedBuyerWorkbook } from "../src/lib/procurement/buyerWorkbookCells";
import { supplierSearchEligibility } from "../src/lib/workflow/supplierSearchEligibility";

describe("default native routing and original evidence",()=>{
 it("uses native routing by default and respects an explicit stop or invalid setting",()=>{
   const before=process.env.ARGUS_AGENT_FIRST_ENABLED;try{delete process.env.ARGUS_AGENT_FIRST_ENABLED;expect(nativeIntakeEnabled()).toBe(true);vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","0");expect(nativeIntakeEnabled()).toBe(false);vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","off");expect(nativeIntakeEnabled()).toBe(false)}finally{vi.unstubAllEnvs();if(before!==undefined)process.env.ARGUS_AGENT_FIRST_ENABLED=before}
 });
 it("cannot invent an authorized channel, bypass a zero budget, or turn read-only setup into outreach",()=>{
   const base={sales:"sales@example.invalid",procurement:null,whatsapp:null,caseCalls:24,monthlyAed:20,research:false,outreach:false};
   expect(deriveIntakePolicy(base)).toMatchObject({allowSalesText:true,allowPublicResearch:false,allowNonbindingRfq:false,agentFirst:{governor:true,maxCalls:24}});
   expect(deriveIntakePolicy({...base,monthlyAed:0})).toBeNull();expect(deriveIntakePolicy({...base,sales:null})).toBeNull();expect(deriveIntakePolicy({...base,procurement:base.sales})).toBeNull();
 });
 it("does not widen an older authorization or undo a company stop during normal setup",()=>{
  const proposed=deriveIntakePolicy({sales:"sales@example.invalid",procurement:"proc@example.invalid",whatsapp:null,caseCalls:24,monthlyAed:10,research:true,outreach:true})!;
  const old={enabled:true,processor:"OPENAI_RESPONSES",mailbox:proposed.mailbox,allowSalesText:true,allowSalesDocuments:false,allowNonbindingRfq:false};
  expect(upgradedIntakePolicy(old,proposed)).toMatchObject({...old,agentFirst:{enabled:true}});for(const change of [{enabled:false},{agentFirst:{enabled:false}},{allowSalesText:false},{mailbox:"different@example.invalid"},{processor:"other"}])expect(upgradedIntakePolicy({...old,...change},proposed)).toBeNull();
 });
 it("recognizes explicit lever operation, not lever options or contradictory operation modes",()=>{
   for(const sample of ["BALL SW, LEVER OP.","lever-operated","LeverOperated","LEVER OP"])expect(valveOperationFromLine(sample)).toBe("Lever");
   for(const sample of ["LEVER OPTIONAL","Lever Option","LEVER OP. / HANDWHEEL","Not lever operated","LEVER OP. (optional)"])expect(valveOperationFromLine(sample)).toBeNull();
 });
 it("keeps uncertain allocation distinct from an inventory observation",()=>{
   const line={description:"ball valve",quantity:3,unit:null,inventoryStatus:"CLARIFY",matchedProductId:null,stockMatchStatus:null,inventoryCheckedAt:null,stockIsStale:false,quantityFromStock:0,missingFields:'["Unit"]',sourcingStatus:"NOT_STARTED"};
   expect(supplierSearchEligibility(line)).toMatchObject({stockKnown:false,toSource:null,eligible:false});
   const checked={...line,unit:"pcs",missingFields:"[]",inventoryCheckedAt:new Date(),inventoryStatus:"NONE",stockMatchStatus:"NO_MATCH"};
   expect(supplierSearchEligibility(checked)).toMatchObject({stockKnown:false,displayStatus:"UNKNOWN"});
   expect(supplierSearchEligibility({...checked,matchedProductId:"test-product",stockMatchStatus:"EXACT",matchedStockJson:JSON.stringify({confirmedZero:true})})).toMatchObject({stockKnown:true,displayStatus:"NONE",fromStock:0,toSource:3});
   expect(supplierSearchEligibility({...checked,matchedProductId:"test-product",stockMatchStatus:"EXACT",matchedStockJson:JSON.stringify({note:"The company is configured to source first, so nothing was taken from stock for this item."})})).toMatchObject({stockKnown:false,displayStatus:"UNKNOWN"});
   expect(supplierSearchEligibility({...checked,matchedProductId:"test-product",stockMatchStatus:"EXACT",stockIsStale:true})).toMatchObject({stockKnown:false,displayStatus:"UNCHECKED"});
 });
 it("rejects a tampered cached total, cross-row reference and hidden product detail, including apparently plausible cached quantities",async()=>{
  for(const mutation of ["valid","wrong total","cross row","hidden description"]){
   const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Items");
   sheet.addRow(["Sr. No.","Description","Qty A","Qty B","Final Qty"]);sheet.addRow([1,"Gate valve LEVER OP.",3,2,{formula:mutation==="cross row"?"C3+D3":"C2+D2",result:mutation==="wrong total"?6:5}]);
   sheet.getColumn(3).hidden=true;sheet.getColumn(4).hidden=true;if(mutation==="hidden description")sheet.getColumn(2).hidden=true;
   let why="";const projection=await boundedBuyerWorkbook(Buffer.from(await book.xlsx.writeBuffer()),r=>{why=r});if(mutation==="valid")expect(projection,why)?.toHaveLength(1);else expect(projection,mutation).toBeNull();
  }
 });
 it.skipIf(!process.env.ARGUS_VERIFIED_SAMPLE_XLSX)("replays the authorized byte-identical workbook without a database or model",async()=>{
   const path=process.env.ARGUS_VERIFIED_SAMPLE_XLSX!,b=readFileSync(path),name=basename(path);
   expect(createHash("sha256").update(b).digest("hex")).toBe(process.env.ARGUS_VERIFIED_SAMPLE_SHA);
   const w=new ExcelJS.Workbook();await w.xlsx.load(b as unknown as Parameters<typeof w.xlsx.load>[0]);
   const doc={...await analyzeDocument(b,name),id:"exact-sample",filename:name,kind:"excel" as const};
   const pkt=classifyProcurementPacket([doc],{id:"replay",subject:"RFQ",body:"Please quote the items in the attached workbook."});
   let why="";const projection=await boundedBuyerWorkbook(b,r=>{why=r});expect(projection,why).toHaveLength(19);
   const {items}=extractProcurementRows(pkt);expect(items).toHaveLength(19);const sheet=w.worksheets[0];
   for(const [i,x] of items.entries()){
     const row=x.procurementEvidence.rowNumber;expect(row).toBe(i+3);expect(projection![i].locator.row).toBe(row);expect(projection![i].cells[2]).toBe(String(x.quantity));expect(projection![i].cells[3]).toBe("");
     const qty=sheet.getCell("H"+row).value as {result:number};expect(x.quantity).toBe(qty.result);
     expect(x.quantity).toBe(["D","E","F"].reduce((a,c)=>a+Number(sheet.getCell(c+row).value??0),0));
     expect(x.procurementEvidence.description.trim()).toBe(String(sheet.getCell("C"+row).value).trim());expect(x.unit??null).toBeNull();
     if(/\blever\s+op/i.test(x.procurementEvidence.description))expect(x.industrialSpec?.attributes.operation).toBe("Lever");
   }
   expect(verifyProcurementRows(pkt.rows,items,pkt.references).filter(x=>/operation|quantity_mismatch|cross_row/i.test(x.code))).toEqual([]);
 });
});
