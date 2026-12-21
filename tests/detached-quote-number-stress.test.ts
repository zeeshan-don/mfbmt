import {describe,expect,it} from "vitest";
import {quoteTableRows,quoteTextRows} from "../src/lib/intake/detachedQuoteRows";
import {currentMessageScope,decisiveCurrentIntent} from "../src/lib/ai/currentMessageIntent";
import type {ExtractedTable} from "../src/lib/intake/documents-core";

function table(rows:string[][],header=["No","Description","Qty","Unit","Price"]):ExtractedTable{
 return {id:"fixture",source:"fictional",sheet:"Quote",slide:null,page:null,confidence:"HIGH",units:[],header,
   rows:rows.map((cells,i)=>({rowNumber:i+2,cells}))};
}
const row=(serial:string,quantity:string,price:string,description="Washer")=>[serial,description,quantity,"BOX",price];

describe("detached quote observation without inferred commercial data",()=>{
 it.each([["1,234",null],["1.234",null],["1,234.50",1234.5],["1.234,50",1234.5],["1,234,567",1234567],["1.234.567",1234567],["0,125",0.125],["2,5",2.5],["12",12]])(
  "preserves quantity %s and leaves genuine locale ambiguity unresolved", (raw,want)=>{
   const [r]=quoteTableRows(table([row("1",raw,"1,234")]),"synthetic:file");
   expect(r).toMatchObject({quantity:want,observedPrice:"1,234",currency:null,priceBasis:null,pricingEligible:false});
   expect(r.rawCells).toEqual(row("1",raw,"1,234"));
  });
 it("preserves a price as printed, even if the symbol could name several currencies",()=>{
  const [o]=quoteTableRows(table([row("1","2,5","$4,25")]),"synthetic:file");
  expect(o).toMatchObject({quantity:2.5,observedPrice:"4,25",currency:null,priceBasis:null,pricingEligible:false});
  expect(o.rawCells[4]).toBe("$4,25");
  const [headerPrice]=quoteTableRows(table([row("1","50","0.51")],["No","Description","Qty","Unit","Unit Price ($)"]),"synthetic:file");
  expect(headerPrice).toMatchObject({quantity:50,observedPrice:"0.51",priceBasis:"BOX",priceLabel:"Unit Price ($)",currency:null,pricingEligible:false});
 });
 it("does not turn a supplier total into a product and preserves duplicate offers",()=>{
  const duplicate=[row("1","12","4.75"),row("2","12","4.75")];
  const amount=row("3","24","114.00","Grand Total");
  const kept=quoteTableRows(table([...duplicate,amount]),"synthetic:file");
  expect(kept.map(r=>[r.rowNumber,r.sourceLine,r.description,r.observedPrice,r.priceBasis,r.pricingEligible]))
   .toEqual([[1,2,"Washer","4.75",null,false],[2,3,"Washer","4.75",null,false]]);
  expect(quoteTableRows(table([duplicate[0],amount,duplicate[1]]),"synthetic:file")).toEqual([]);
  expect(quoteTableRows(table([row("1","4","0.95","Total Tool Series")]),"synthetic:file")).toHaveLength(1);
  const text="1. Washers - 3 NOS - 5.25 EA";
  expect(quoteTextRows(text+"\n2. Grand Total - 3 NOS - 15.75 EA","synthetic:text").map(o=>o.description)).toEqual(["Washers"]);
  expect(quoteTextRows(text+"\n2. Grand Total - 3 NOS - 15.75 EA\n3. Bearings - 8 NOS - 2.00 EA","synthetic:text")).toEqual([]);
 });
 it("refuses nonliteral serials and duplicate source positions",()=>{
  for(const invalid of ["1e0","1.0","0x1","+1","0"]){
   expect(quoteTableRows(table([row(invalid,"3","1.25")]),"synthetic:file")).toEqual([]);
  }
  const t=table([row("1","3","1.25"),row("2","3","1.25")]);
  t.rows[1].rowNumber=t.rows[0].rowNumber;
  expect(quoteTableRows(t,"synthetic:file")).toEqual([]);
  const ambiguous=table([[...row("1","3","1.25"),"7"]],["No","Description","Qty","Unit","Price","Line"]);
  expect(quoteTableRows(ambiguous,"synthetic:file")).toEqual([]);
 });
 it("does not infer unit pricing or add quantities where a line says per piece and orders packs",()=>{
  const body="We are pleased to provide the following quote.\n1. Indoor fittings — 9 PACKS — AED 2.50 PER PIECE";
  const [o]=quoteTextRows(body,"synthetic:body");
  expect(o).toMatchObject({quantity:9,unit:"PACKS",observedPrice:"2.50",currency:"AED",priceBasis:"PER PIECE",pricingEligible:false});
  expect(o).not.toHaveProperty("minimumOrder");
  expect(o).not.toHaveProperty("lineTotal");
 });
 it("refuses contradictory currency instead of showing a misleading complete prefix",()=>{
  const text="1. Washer - 3 PCS - 4.50 EA";
  expect(quoteTextRows(text+"\n2. Bearing - 20 PCS - AED 2.40 USD EA","synthetic:body")).toEqual([]);
  expect(quoteTextRows(text+"\n2. Bearing - 20 PCS - pending EA","synthetic:body")).toEqual([]);
  expect(quoteTableRows(table([row("1","3","AED 1.25 USD")]),"synthetic:file")).toEqual([]);
  expect(quoteTableRows(table([row("1","3","AED 1.25")],["No","Description","Qty","Unit","Price (USD)"]),"synthetic:file")).toEqual([]);
  expect(quoteTableRows(table([row("1","3","$1.25")],["No","Description","Qty","Unit","Price (EUR)"]),"synthetic:file")).toEqual([]);
  expect(quoteTableRows(table([row("1","3","$1.25")],["No","Description","Qty","Unit","Price (CAD)"]),"synthetic:file")[0].currency).toBe("CAD");
 });
 it("never converts a signed quantity or credit into an unsigned quote",()=>{
  const source="1. Washers-30NOS - 2.80 EA";
  expect(quoteTextRows(source,"fixture")).toHaveLength(1);
  for(const tail of ["2. Gasket - 3 NOS -4.50 EA","2. Gasket - 3 NOS - -4.50 EA",
   "2. Gasket - 3 NOS −4.50 EA","2. Gasket -3 NOS - 4.50 EA","2. Gasket - 0 NOS - 4.50 EA"]){
   expect(quoteTextRows(source+"\n"+tail,"synthetic:body")).toEqual([]);
  }
  expect(quoteTextRows("1. Bearing - 4 PCS @4.50 EA","fixture")).toHaveLength(1);
 });
 it("only reads authored supplier offers while buyer request and historical quoted prices remain separate",()=>{
  const old="On Thursday, Alex wrote:\n> Please send prices for our new order.\n> 1. Gasket - 1 PCS - 5.50 EA";
  const present="We are pleased to provide the following quote.\n1. Washer - 2 NOS - 4.50 EA";
  const quoted=currentMessageScope(present+"\n"+old,null,"EMAIL");
  expect(decisiveCurrentIntent({hasAttachments:false},quoted)?.classification).toBe("SUPPLIER");
  expect(quoteTextRows(quoted.body,"synthetic:authored").map(o=>o.description)).toEqual(["Washer"]);
  const demand=currentMessageScope("Please quote 3 gaskets.\n"+old,null,"EMAIL");
  expect(decisiveCurrentIntent({hasAttachments:false},demand)?.classification).toBe("RFQ");
  expect(quoteTextRows(demand.body,"synthetic:authored")).toEqual([]);
 });
});
