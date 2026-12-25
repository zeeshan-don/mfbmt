import {describe,expect,it} from "vitest";
import {ordinaryOfferWorklist} from "../src/lib/procurement/supplierOfferProgress";
const version="a".repeat(64),witness=Array.from({length:47},(_,i)=>({lineNo:i+1,sourceLine:11+i*2,description:"Fixture dimensioned pipe "+(i+1),quantity:i+1,unit:"MTR",price:"12.50",currency:"AED"}));
const lines=witness.map(w=>({id:"source-line-"+w.lineNo,lineNo:w.lineNo})).concat({id:"not-quoted",lineNo:48});
const saved=witness.map(w=>({id:"offer-"+w.lineNo,enquiryItemId:"source-line-"+w.lineNo,offeredDescription:w.description,unitPrice:"12.5",currency:"AED",evidenceJson:JSON.stringify({sourceVersion:version,sourceLine:w.sourceLine,quantityText:String(w.quantity),unitText:w.unit,priceText:w.price,currency:w.currency})}));
describe("authenticated ordinary quote physical-row progress",()=>{
 it("preserves every quoted row through 20+20+7 disjoint batches; a genuinely unquoted RFQ sibling remains unquoted",()=>{
  for(const n of [0,20,40,47]){
   const w=ordinaryOfferWorklist(witness,lines,saved.slice(0,n),version);
   expect(w?.recordedSourceLines).toEqual(witness.slice(0,n).map(x=>x.sourceLine));
   expect(w?.pending).toEqual(witness.slice(n).map(x=>({lineId:"source-line-"+x.lineNo,sourceLine:x.sourceLine})));
  }
 });
 it("cannot accept a duplicate, ambiguous/moved physical row, or missing source authority",()=>{
  expect(ordinaryOfferWorklist(witness,lines,[saved[0],saved[0]],version)).toBeNull();
  expect(ordinaryOfferWorklist(witness,lines,[{...saved[0],enquiryItemId:saved[1].enquiryItemId}],version)).toBeNull();
  expect(ordinaryOfferWorklist(witness,lines,[{...saved[0],evidenceJson:saved[0].evidenceJson.replace(version,"b".repeat(64))}],version)).toBeNull();
  expect(ordinaryOfferWorklist(witness,lines.slice(1),[],version)).toBeNull();
  expect(ordinaryOfferWorklist([],lines,[],version)).toBeNull();
  expect(ordinaryOfferWorklist([{...witness[0],sourceLine:0}],lines,[],version)).toBeNull();
  expect(ordinaryOfferWorklist([witness[0],{...witness[1],sourceLine:witness[0].sourceLine}],lines,[],version)).toBeNull();
 });
 it("revalidates recorded quantities, prices, exact source wording and currency instead of trusting a prior row count",()=>{
  for(const v of [{...saved[0],unitPrice:"12.51"},{...saved[0],currency:"USD"},{...saved[0],offeredDescription:"Different pipe"},{...saved[0],evidenceJson:saved[0].evidenceJson.replace('"quantityText":"1"','"quantityText":"2"')},{...saved[0],evidenceJson:saved[0].evidenceJson.replace('"priceText":"12.50"','"priceText":"12.5"')}])
   expect(ordinaryOfferWorklist(witness,lines,[v],version)).toBeNull();
 });
});
