import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { example } from "./fixtures/source-options";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";
import { prepareSourceOptions, readOptionsDiscoveryObservation, type OptionState } from "../src/lib/unattended/sourceOptionsHandoff";
import { setupOptionsCapture,captureSourceOptions,captureOptionReply } from "./acceptance/source-options-capture";
import type { SourcingPolicyRecord } from "../src/lib/unattended/policy";
const cell=(v:unknown,k:string)=>(v as Record<string,unknown>|undefined)?.[k];
function stateFor(suffix="vendor"):OptionState {
 const source=example(),site=suffix+".test",to="sales@"+site,now=source.now.toISOString(),page="https://"+site+"/contact";
 const q=sourceBackedOptions(source).get("L")!;
 return {source,policy:{organizationId:"T",pausedAt:null,outreachEnabled:true,version:1,maxItemsPerEnquiry:50,escalationJson:"{}"} as SourcingPolicyRecord,
   stock:{organizationId:"T",enquiryItemId:"L",inventoryStatus:"NONE",quantityFromStock:0,quantityToSource:25,matchedProductId:null,stockMatchStatus:null,checkedAt:source.now,stale:false},
   mailbox:{organizationId:"T",role:"PROCUREMENT",address:"procurement@business.test",connected:true,sendEnabled:true},
   supplier:{organizationId:"T",id:suffix,name:"Supplier",domain:site,website:"https://"+site,email:to,contacts:[],identityStatus:"VERIFIED",status:"ACTIVE",doNotContact:false,bounced:false,isDemo:false},
   observation:{id:suffix+"-obs",organizationId:"T",enquiryId:"E",lineId:"L",supplierId:suffix,source:"OPTIONS_DISCOVERY",qualified:false,
     purpose:"OPTIONS_ONLY",version:1,sourceMessageId:q.sourceMessageId,sourceKey:q.sourceKey,sourceBodyHash:q.sourceBodyHash,policyVersion:1,
     observedProductPage:true,sourceUrl:"https://"+site+"/products/fasteners",
     observedProductAt:now,capabilityText:"We supply "+source.lines[0].description,
     contactProvenance:{hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",officialContactUrl:page,verifiedEmail:to,
       pages:[{status:"PUBLIC_PAGE",sourceUrl:page,emails:[to],retrievedAt:now}]}},deniedRecipients:[],priorContacts:[]};
}
const brief=(state:OptionState)=>sourceBackedOptions(state.source).get("L")!;
it("fake supplier receives exactly one current quoted-as-written line, no buyer/owner ask, duplicate and restart unchanged, matched option reply is never an exact offer",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"argus-opt-test-")),a=join(dir,"ledger.sqlite"),b=join(dir,"inbox.sqlite");
 let ledger=new DatabaseSync(a),inbox=new DatabaseSync(b);
 try{
   setupOptionsCapture(ledger,inbox);
   const state=stateFor(),q=brief(state),packet=prepareSourceOptions(q,state)!;
   expect(packet).not.toBeNull();expect(packet.text).toContain(q.description);expect(packet.text).toContain("25 EA");
   expect(packet.text).toContain(q.supplierQuestion);expect(packet.html).toContain(q.supplierQuestion);
   expect(packet.text).not.toMatch(/M12 x|buyer must|owner|confirmed stock|40 mm/i);
   const read=async()=>state;
   expect(await Promise.all([captureSourceOptions(ledger,inbox,packet,q,read),captureSourceOptions(ledger,inbox,packet,q,read)])).toEqual(["CAPTURED","DUPLICATE"]);
   ledger.close();inbox.close();ledger=new DatabaseSync(a);inbox=new DatabaseSync(b);setupOptionsCapture(ledger,inbox);
   expect(await captureSourceOptions(ledger,inbox,packet,q,read)).toBe("DUPLICATE");
   const received=inbox.prepare("SELECT * FROM opt_inbox").all();expect(received).toHaveLength(1);
   expect(received[0]).toMatchObject({address:packet.to,sender:packet.from,body:packet.text,html:packet.html});
   const reply={tenant:"T",from:packet.to,to:packet.from,inReplyTo:String(cell(received[0],"providerid")),externalMessageId:"fake-reply-id",
     body:"We offer lengths 40 mm and 60 mm separately. Price on request."};
   for(const bad of [{tenant:"other"},{from:"spoof@not-supplier.test"},{to:"sales@business.test"},{inReplyTo:"no-link"}])
     expect(captureOptionReply(ledger,inbox,{...reply,...bad})).toBe("UNMATCHED");
   expect(captureOptionReply(ledger,inbox,reply)).toBe("OPTION_PROPOSAL_ONLY");expect(captureOptionReply(ledger,inbox,reply)).toBe("DUPLICATE");
   expect(ledger.prepare("SELECT kind,raw FROM opt_reply").all()).toEqual([{kind:"OPTION_PROPOSAL_ONLY",raw:reply.body}]);
   expect(ledger.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>cell(r,"name")).sort()).toEqual(["opt_claim","opt_reply"]);
 }finally{ledger.close();inbox.close();unlinkSync(a);unlinkSync(b);rmdirSync(dir);}
});
it("lost simulated receipt never triggers automatic retry, including a new source row ID",async()=>{
 const a=new DatabaseSync(":memory:"),b=new DatabaseSync(":memory:");try{
 setupOptionsCapture(a,b);const state=stateFor(),q=brief(state),p=prepareSourceOptions(q,state)!;
 expect(await captureSourceOptions(a,b,p,q,async()=>state,"lost-after-receipt")).toBe("UNKNOWN");
 state.source.lines[0].id="new-row";state.stock.enquiryItemId="new-row";state.observation.lineId="new-row";
 const q2=sourceBackedOptions(state.source).get("new-row")!,p2=prepareSourceOptions(q2,state)!;
 expect(p2.operationKey).toBe(p.operationKey);expect(await captureSourceOptions(a,b,p2,q2,async()=>state)).toBe("UNKNOWN");
 expect(cell(b.prepare("SELECT COUNT(*) AS n FROM opt_inbox").get(),"n")).toBe(1);
 }finally{a.close();b.close();}
});
it("caps all options at 3 unique suppliers per source line, including ordinary RFQ slots",async()=>{
 const a=new DatabaseSync(":memory:"),b=new DatabaseSync(":memory:");try{setupOptionsCapture(a,b);
 for(let i=1;i<=4;i++){const state=stateFor("vendor"+i);state.priorContacts=[{supplierId:"prior",email:"quotes@prior.test"}];const q=brief(state),p=prepareSourceOptions(q,state)!;
 expect(await captureSourceOptions(a,b,p,q,async()=>state)).toBe(i<=2?"CAPTURED":"HELD");}
 expect(cell(b.prepare("SELECT COUNT(*) AS n FROM opt_inbox").get(),"n")).toBe(2);
 }finally{a.close();b.close();}
});
it.each(["pause","pausedOwner","wrongPolicy","sales","noMailbox","stock","stale","quantity","tenant","prior","excluded","foreignPage","stalePage","tender","directory","evidenceScope","bounce","rejected","contactDifferent","changedSource","badBody","specialTerms","realAddress","promoted","legacySearch","cache","wrongPurpose","staleBodyProof","staleSourceKey","staleProofId","changedEvidence","lowerCap","policyRevision","invalidTime","match","partialCoverage","unclearCoverage"] as const)(
 "does not deliver for %s",async tag=>{
 const state=stateFor(),q=brief(state),packet=prepareSourceOptions(q,state)!,a=new DatabaseSync(":memory:"),b=new DatabaseSync(":memory:");
 try{setupOptionsCapture(a,b);
 if(tag==="match")state.stock.stockMatchStatus="EXACT";if(tag==="partialCoverage")state.stock.quantityToSource=15;if(tag==="unclearCoverage")state.stock.inventoryStatus="UNCHECKED";
 if(tag==="promoted")Object.assign(state.observation,{qualified:true});
 if(tag==="legacySearch")Object.assign(state.observation,{source:"SEARCH"});
 if(tag==="cache")Object.assign(state.observation,{source:"SEARCH_CACHE"});
 if(tag==="wrongPurpose")Object.assign(state.observation,{purpose:"EXACT_OFFER"});
 if(tag==="staleBodyProof")state.observation.sourceBodyHash="a".repeat(64);
 if(tag==="staleSourceKey")state.observation.sourceKey="not-the-observed-source";
 if(tag==="staleProofId")state.observation.sourceMessageId="different";
 if(tag==="changedEvidence")state.observation.id="different-observation";
 if(tag==="lowerCap")state.policy.escalationJson='{"maxContactsPerLine":0}';if(tag==="policyRevision")state.policy.version=2;
 if(tag==="invalidTime")state.stock.checkedAt=new Date(NaN);
 if(tag==="pause")state.policy.pausedAt=new Date();if(tag==="pausedOwner")state.policy.outreachEnabled=false;
 if(tag==="wrongPolicy")state.policy.organizationId="foreign";if(tag==="sales")state.mailbox.role="SALES";if(tag==="noMailbox")state.mailbox.connected=false;
 if(tag==="stock")state.stock.inventoryStatus="AVAILABLE";if(tag==="stale")state.stock.checkedAt=new Date(0);
 if(tag==="quantity")state.source.lines[0].quantity=20;if(tag==="tenant")state.supplier.organizationId="foreign";
 if(tag==="prior")state.priorContacts=[{supplierId:state.supplier.id,email:state.supplier.email}];
 if(tag==="excluded")state.deniedRecipients=[state.supplier.email];if(tag==="foreignPage")state.observation.sourceUrl="https://unrelated.test/products/bolts";
 if(tag==="stalePage")state.observation.observedProductAt="2020-01-01";if(tag==="tender")state.observation.capabilityText="Invitation to tender; bidders shall submit tender documents. "+q.description;
 if(tag==="directory")state.observation.sourceUrl="https://vendor.test/directory/fasteners";
 if(tag==="evidenceScope")state.observation.enquiryId="another";if(tag==="bounce")state.supplier.bounced=true;
 if(tag==="rejected")state.source.lines[0].reviewStatus="REJECTED";if(tag==="contactDifferent")state.supplier.email="changed@vendor.test";
 if(tag==="changedSource"&&state.source.message)state.source.message.bodyHash="wrong";if(tag==="badBody")packet.text+=" approve";
 if(tag==="specialTerms"&&state.source.message)state.source.message.subject="Please quote EXW with MTC";
 if(tag==="realAddress"){state.mailbox.address="procurement@not-test.com";Object.assign(packet,prepareSourceOptions(q,state));}
 expect(await captureSourceOptions(a,b,packet,q,async()=>state)).toBe("HELD");
 expect(cell(b.prepare("SELECT COUNT(*) AS n FROM opt_inbox").get(),"n")).toBe(0);
 }finally{a.close();b.close();}
});

it("collection planner's actual uncovered line goes through the rechecked options handoff to the isolated recipient only",async()=>{
 const state=stateFor(),x=state.source;state.stock.inventoryStatus="CLARIFY";const none={findMany:async()=>[]};
 const client={sourcingPolicy:{findFirst:async()=>({...state.policy,sourcingMode:"COMPANY_ROUNDS",planningDeadlineHours:1})},
   enquiry:{findUnique:async()=>({...x.enquiry,contactId:"C",items:x.lines})},sourcingDiscoveryLine:none,sourcingCandidateEvidence:none,
   supplierThread:none,excludedContact:none,supplier:none,supplierQuoteItem:none,
   message:{findFirst:async()=>x.message},contact:{findFirst:async()=>x.buyer},sourcingOutreachPlan:{findFirst:async()=>null}};
 const plan=await buildPlanPayload(x.enquiry.id,client as unknown as Parameters<typeof buildPlanPayload>[1]);
 const q=plan.uncovered[0].supplierOptions!;
 const a=new DatabaseSync(":memory:"),b=new DatabaseSync(":memory:");try{setupOptionsCapture(a,b);
 const frozen=prepareSourceOptions(q,state)!;
 expect(await captureSourceOptions(a,b,frozen,q,async()=>state)).toBe("CAPTURED");
 expect(frozen.inventoryBasis).toBe("MARKET_RESEARCH_NO_STOCK_CLAIM");expect(frozen.text).toContain("Buyer-stated quantity for market research only: 25 EA. This is not a confirmed shortage.");
 expect(b.prepare("SELECT address, body FROM opt_inbox").get()).toMatchObject({address:"sales@vendor.test",body:frozen.text});
 expect(plan.suppliers).toEqual([]);expect(plan.lines).toEqual([]); // real transport remains untouched
 }finally{a.close();b.close();}
});

it("accepts the persisted options evidence schema but not promoted, legacy or corrupted records",()=>{
 const state=stateFor(),o=state.observation;
 const {id,organizationId,enquiryId,lineId:enquiryItemId,supplierId,source,qualified,...proof}=o;
 const row={id,organizationId,enquiryId,enquiryItemId,supplierId,source,qualified,evidenceJson:JSON.stringify(proof)};
 expect(readOptionsDiscoveryObservation(row)).toEqual(o);
 expect(readOptionsDiscoveryObservation({...row,source:"SEARCH"})).toBeNull();
 expect(readOptionsDiscoveryObservation({...row,qualified:true})).toBeNull();
 expect(readOptionsDiscoveryObservation({...row,evidenceJson:JSON.stringify({...proof,purpose:"EXACT_OFFER"})})).toBeNull();
 expect(readOptionsDiscoveryObservation({...row,evidenceJson:JSON.stringify({...proof,sourceBodyHash:"wrong"})})).toBeNull();
 expect(readOptionsDiscoveryObservation({...row,enquiryItemId:"other"})?.lineId).toBe("other");
});

