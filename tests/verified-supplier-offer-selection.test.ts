import {describe,expect,it} from "vitest";
import {caseVerifiedSupplierOfferSelectionTool,expandVerifiedSupplierOfferSelection} from "../src/lib/procurement/responsesReply";
const version="a".repeat(64);
const witness=Array.from({length:47},(_,i)=>({sourceLine:i+11,lineNo:i+1,description:"Industrial valve "+(i+1)+" "+("source specification ".repeat(12)).trim(),quantity:i+1,unit:"PCS",price:(i+1)+".2500",currency:"AED"}));
const lines=witness.map(w=>({id:"line-"+w.lineNo,lineNo:w.lineNo}));
type Saved=Parameters<typeof expandVerifiedSupplierOfferSelection>[3][number];
const saved=(rows:NonNullable<ReturnType<typeof expandVerifiedSupplierOfferSelection>>["rows"]):Saved[]=>rows.map(r=>({id:"offer-"+r.sourceLine,enquiryItemId:r.lineId,offeredDescription:r.description,unitPrice:r.priceText,currency:r.currency,evidenceJson:JSON.stringify({sourceVersion:version,sourceLine:r.sourceLine,quantityText:r.quantityText,unitText:r.unitText,priceText:r.priceText,currency:r.currency})}));
describe("compact verified supplier quotation source selection",()=>{
 it("47 physical rows in 20/20/7 bounded outputs, exact immutable facts and original price scale",()=>{
  const selections=[witness.slice(0,20),witness.slice(20,40),witness.slice(40)],recorded:Saved[]=[];
  for(const group of selections){
   const args={sourceVersion:version,sourceLines:group.map(w=>w.sourceLine)};
   // With long descriptions the expanded JSON exceeds the model output
   // allowance. The model sends only < 200 characters, no commercial fields.
   expect(JSON.stringify(args).length).toBeLessThan(200);
   const result=expandVerifiedSupplierOfferSelection(args,witness,lines,recorded,version);
   expect(result?.rows).toHaveLength(group.length);
   expect(result?.rows.map(r=>[r.sourceLine,r.description,r.quantityText,r.unitText,r.priceText,r.currency])).toEqual(group.map(w=>[w.sourceLine,w.description,String(w.quantity),w.unit,w.price,w.currency]));
   recorded.push(...saved(result!.rows));expect(expandVerifiedSupplierOfferSelection(args,witness,lines,recorded,version)).toBeNull();
  }
  expect(recorded).toHaveLength(47);expect(new Set(recorded.map(r=>r.enquiryItemId)).size).toBe(47);
  expect(caseVerifiedSupplierOfferSelectionTool.name).toBe("record_verified_supplier_offers");
  expect(Object.keys(caseVerifiedSupplierOfferSelectionTool.parameters.properties)).toEqual(["sourceVersion","sourceLines"]);
 });
 it("rejects duplicate, stale, unrecognized or oversized source lines and any model-supplied commercial fields",()=>{
  for(const args of [
   {sourceVersion:version,sourceLines:[11,11]},
   {sourceVersion:"b".repeat(64),sourceLines:[11]},
   {sourceVersion:version,sourceLines:[10]},
   {sourceVersion:version,sourceLines:[11,9999]},
   {sourceVersion:version,sourceLines:Array.from({length:21},(_,i)=>11+i)},
   {sourceVersion:version,sourceLines:[11],price:"1.00"},
   {sourceVersion:version,sourceLines:["11"]},
   {sourceVersion:version,sourceLines:[]},
  ])expect(expandVerifiedSupplierOfferSelection(args,witness,lines,[],version)).toBeNull();
 });
 it("rejects unmatched or duplicate verified witness mapping and mismatched saved offer evidence",()=>{
  const args={sourceVersion:version,sourceLines:[11]};
  expect(expandVerifiedSupplierOfferSelection(args,witness,lines.slice(1),[],version)).toBeNull();
  expect(expandVerifiedSupplierOfferSelection(args,[...witness,{...witness[0]}],lines,[],version)).toBeNull();
  expect(expandVerifiedSupplierOfferSelection(args,witness,[...lines,{...lines[0]}],[],version)).toBeNull();
  const first=expandVerifiedSupplierOfferSelection(args,witness,lines,[],version)!;
  const accepted=saved(first.rows);
  expect(expandVerifiedSupplierOfferSelection({sourceVersion:version,sourceLines:[12]},witness,lines,[{...accepted[0],unitPrice:"1"}],version)).toBeNull();
  expect(expandVerifiedSupplierOfferSelection(args,[],lines,[],version)).toBeNull();
 });
});
