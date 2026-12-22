import { expect, it } from "vitest";
import { hasNonbindingBodyTerms } from "../src/lib/unattended/sourceOptionsTerms";
import { buildOptionsGroup,groupMeta,planOptionReservations,type OptionMember } from "../src/lib/unattended/sourceOptionsGroup";
import { readOptionReplyRows } from "../src/lib/unattended/sourceOptionsReplyRows";
import type { OptionPacket } from "../src/lib/unattended/sourceOptionsHandoff";
const pairs=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const body=["DEAR SIR,","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.",...pairs.map(([s,n],i)=>(i+1)+"."+s+"-"+n+"NOS")].join("\n");
const signature=["Thanks & Regards,","A TESTER -011111111","Purchase Dept","Tel: +000-00- 111111 | 248","Mob:  000-0000000/000000","Fax: +000-00- 111111,111111111","Web: <http://www.test.invalid/> www.test.invalid","Email: <mailto:buyer@test.invalid> buyer@test.invalid"].join("\n");
const p:OptionPacket[]=pairs.map(([description,requestedQuantity],idx)=>({lineNo:idx+1,lineId:"L"+idx,sourceLineKey:"key"+idx,operationKey:"op"+idx,
  kind:"NONBINDING_OPTIONS",tenant:"T",enquiryId:"E",supplierId:"S",mode:"OPTIONS_ONLY",inventoryBasis:"MARKET_RESEARCH_NO_STOCK_CLAIM",policyVersion:1,
  contactLimit:1,sourceBodyHash:"source",observationDigest:"obs"+idx,from:"procurement@local.test",to:"sales@vendor.test",description,requestedQuantity,
  requestUnit:"NOS",supplierQuestion:"Please state the offered specification.",subject:"single"+idx,text:"single",html:"<p>single</p>",correlation:"fake"+idx}));
it("authored seven-row price request and contact-only footer have no lost operational terms",()=>{
 expect(hasNonbindingBodyTerms(body,null,null)).toBe(true);
 expect(hasNonbindingBodyTerms(body+"\n"+signature,"Original enquiry",null)).toBe(true);
 for(const extra of ["Ship to Dubai by Monday","Include a certificate.","Note: MTC 3.1","Net 30"])expect(hasNonbindingBodyTerms(body+"\n"+signature+"\n"+extra,null,null)).toBe(false);
 expect(hasNonbindingBodyTerms(body,"Urgent delivery",null)).toBe(false);
});
it("prepares one nonbinding, numbered enquiry per supplier; caps and frozen historical groups survive restart and new line observation",()=>{
 const g=buildOptionsGroup(p)!;expect(g.members).toHaveLength(7);
 for(const [i,row] of p.entries()){
  expect(g.text).toContain("Line "+(i+1)+": "+row.description+"\nBuyer-stated quantity for market research only: "+row.requestedQuantity+" NOS");
 }
 expect(g.html).toContain("NUT&amp;BOLT");expect(g.text).not.toContain("buyer@test.invalid");expect(g.text).toMatch(/not a purchase order/i);
 const left={operationKey:g.operationKey,recipient:g.to,meta:groupMeta(g)};
 expect(planOptionReservations([...p].reverse(),[])).toEqual([g]);
 expect(planOptionReservations(p,[left])).toEqual([g]);
 expect(planOptionReservations(p.slice(1),[left])).toEqual([]);
 expect(planOptionReservations(p.map(r=>({...r,to:"other@outreach.test",supplierId:"foreign"})),[left])).toEqual([]);
 expect(buildOptionsGroup([p[0],{...p[1],tenant:"other"}])).toBeNull();
 const alternate=p.map((r,i)=>({...r,operationKey:"alternate"+i,to:"sales@other-vendor.test",supplierId:"S2"}));
 // A retirement does not re-open its former key or consume the freed cap.
 expect(planOptionReservations([...p,...alternate],[],new Set([g.operationKey]))).toEqual([buildOptionsGroup(alternate)]);
 expect(planOptionReservations(alternate,[left])).toEqual([]);
});
const header="Line | Description | Quoted qty | Unit | Unit price | Currency | Available qty | MOQ | Lead time | Valid until | Deviations";
it("matches seven declared option lines, keeps scarce, MOQ and alternative distinct; contact, quantities, currencies and historical text never become commercial authority",async()=>{
 const members:OptionMember[]=p;
 const lines=p.map((r,i)=>[i+1,i===3?"Offered variant":r.description,r.requestedQuantity,i===4?"SET":"NOS",2.25+i,i===5?"":"AED",i===2?1:100,i===1?500:1,"7 days","2027-01-30",i===3?"material differs":"None"].join(" | "));
 const old="\nOn Tue, Dec 8, vendor@example.test wrote:\n"+header+"\n1 | Wrong old terms | 99 | PCS | 999 | AED | 4 | 3 | 2 days | 2030-01-01 | none";
 const parsed=await readOptionReplyRows([header,...lines].join("\n")+old,null,members);expect(parsed.rows).toHaveLength(7);
 expect(parsed.rows.map(r=>r.lineId)).toEqual(p.map(r=>r.lineId));expect(parsed.rows.every(r=>r.commerciallyUsable===false)).toBe(true);
 expect(parsed.rows[1]).toMatchObject({moq:500,quantityStatus:"MOQ_EXCEEDS_REQUEST"});expect(parsed.rows[2]).toMatchObject({availableQty:1,quantityStatus:"PARTIAL_AVAILABILITY"});
 expect(parsed.rows[3].specification).toBe("ALTERNATIVE_OR_UNSPECIFIED");expect(parsed.rows[4].quantityStatus).toBe("DIFFERENT_OR_UNSPECIFIED");
 expect(parsed.rows[5].currency).toBe(null);expect(parsed.rows[0].rawCells[1]).toBe(p[0].description);
 expect((await readOptionReplyRows("Thanks."+old,null,members)).rows).toHaveLength(0);
});


it("keeps an explicit zero availability and an unrecognized currency label out of payable terms",async()=>{
 const txt=header+"\n1 | "+p[0].description+" | 30 | NOS | 2.25 | TBD | 0 | 1 | 3 days | 2027-01-30 | None";
 const result=await readOptionReplyRows(txt,null,p);
 const explicit=await readOptionReplyRows(txt.replace("| 0 | 1 |","| No stock | 1 |"),null,p);
 expect(explicit.rows[0]).toMatchObject({availableQty:0,availabilityStatus:"NONE_DECLARED",quantityStatus:"NO_AVAILABILITY",unitPrice:2.25});
 const blank=await readOptionReplyRows(txt.replace("| 0 | 1 |","|  | 1 |"),null,p);
 expect(blank.rows[0]).toMatchObject({availableQty:null,availabilityStatus:"NOT_STATED",quantityStatus:"AVAILABILITY_UNCONFIRMED"});
 expect(result.rows[0]).toMatchObject({availableQty:0,currency:null,availabilityStatus:"ZERO_STATED",quantityStatus:"NO_AVAILABILITY",commerciallyUsable:false});
});
