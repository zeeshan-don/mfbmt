import type {Prisma} from "@prisma/client";
import {hash,type Memory} from "./caseActions";
import type {CaseFrame,Scope} from "./casePlanner";
import type {GovernorObservation,GovernorCandidate,GovernorTrigger} from "./caseGovernor";
import {caseRequestSource} from "./responsesAgent";
import {parseJson} from "../json";
type Tx=Prisma.TransactionClient;
export async function investigateCase(tx:Tx,sc:Scope,m:Memory,f:CaseFrame){
 const last=m.history.at(-1);if(!last)return null;
 const prior=m.history.slice(-3);
 let trigger:GovernorTrigger|undefined;
 if(!last.ok&&/CONFLICT|STALE|CHANGED/.test(last.code))trigger="SOURCE_CONTRADICTION";
 else if(!last.ok&&/INCOMPLETE|MISSING|INVALID|NO_ELIGIBLE|NO_VERIFIED|CORRECTION/.test(last.code))trigger="SOURCE_VALIDATION_FAILED";
 else if(prior.length===3&&prior.every(a=>a.event===last.event&&a.action===last.action&&a.code===last.code)&&!/^get_inventory|^read_/.test(last.action))trigger="REPEATED_NO_PROGRESS";
 if(!trigger)return null;
 const target=[...new Set(last.targetLines??[])];if(target.length>6)return {snapshotVersion:hash("over-bound:"+m.revision),trigger,candidates:[],observations:[],options:[]};
 const rows=target.length?await tx.enquiryItem.findMany({where:{id:{in:target},organizationId:sc.tenant,enquiryId:sc.enquiry,retiredAt:null},orderBy:{lineNo:"asc"},take:6,select:{id:true,quantity:true,unit:true,extractedJson:true,matchedStockJson:true,sourceRef:true}}):[];
 const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0});
 const observations:GovernorObservation[]=[],sets=new Map<string,{ids:string[];line:string}>(),active=f.events.find(x=>x.id===last.event&&x.version===last.version);if(!active)return null;
 for(const r of rows){
  const ex=parseJson<{sourceVersion?:string}>(r.extractedJson??null,{});
  if(ex.sourceVersion!==m.version||!r.sourceRef)continue;
  const entity="l"+hash(sc.tenant+":"+sc.enquiry+":"+r.id).slice(0,16),ids:string[]=[];
  const add=(kind:GovernorObservation["kind"],field:GovernorObservation["field"],value:string|number,sourceVersion:string)=>{const id="o"+hash(JSON.stringify([entity,kind,field,value,sourceVersion])).slice(0,16);observations.push({id,entity,kind,field,value,revision:m.revision,sourceVersion});ids.push(id)};
  const anchor=original.data&&r.sourceRef.startsWith("message:"+original.data.sourceId+"#L")?Number(r.sourceRef.slice(("message:"+original.data.sourceId+"#L").length)):0;
  const physical=anchor>0&&original.data?.body.split(/\r?\n/)[anchor-1],literal=physical&&/\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*(PCS|NOS|EA|SETS?|KG|BOX|MTR)\s*$/i.exec(physical);
  if(literal&&original.version===m.version){add("REQUEST","QUANTITY",Number(literal[1].replace(/,/g,"")),hash(JSON.stringify([m.version,anchor,literal[0]])));const unit=literal[2].toUpperCase();if(unit!=="MTR")add("REQUEST","UNIT",unit,hash(JSON.stringify([m.version,anchor,literal[0]])));}
  if(r.quantity!==null&&Number.isFinite(r.quantity))add("EXTRACTION","QUANTITY",Number(r.quantity),m.version);
  const stock=parseJson<{sourceVersion?:string;coverage?:{status?:string;fromStock?:number|null;checkedAt?:string}}>(r.matchedStockJson??null,{});
  if(stock.sourceVersion===m.version&&stock.coverage?.checkedAt){const version=hash(JSON.stringify([r.id,stock.coverage]));const status=stock.coverage.status??"";
   add("INVENTORY","STATUS",/COVERED/.test(status)?"AVAILABLE":/PARTIAL/.test(status)?"PARTIAL":/SHORT/.test(status)?"UNAVAILABLE":"UNKNOWN",version);
   if(/COVERED|PARTIAL|SHORT/.test(status)&&typeof stock.coverage.fromStock==="number")add("INVENTORY","QUANTITY",stock.coverage.fromStock,version);}
  const attempts=m.history.filter(h=>h.event===last.event&&h.action===last.action).length;
  add("TOOL_HISTORY","ATTEMPT_COUNT",attempts,hash(JSON.stringify([last.event,last.version,last.action,last.code,m.revision])));
  if(active.lane==="supplier"){const event=await tx.sourcingMessage.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:active.id},select:{threadId:true}});
   const offer=event?.threadId&&await tx.sourcingOfferVersion.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,enquiryItemId:r.id,threadId:event.threadId,status:"VALID"},orderBy:{version:"desc"},select:{id:true,version:true,unitPrice:true,currency:true,leadTimeDays:true}});
   if(offer){const v=hash(JSON.stringify([active.version,offer.id,offer.version]));if(offer.unitPrice!=null)add("OFFER","UNIT_PRICE",Number(offer.unitPrice),v);if(offer.leadTimeDays!=null)add("OFFER","LEAD_DAYS",offer.leadTimeDays,v);if(offer.currency&&["AED","USD","EUR","GBP","INR","SAR","OMR","QAR","BHD","KWD"].includes(offer.currency))add("OFFER","CURRENCY",offer.currency,v);}
  }
  const candidates=await tx.sourcingCandidateEvidence.count({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,enquiryItemId:r.id,qualified:true}});
  add("SOURCING","CANDIDATE_COUNT",candidates,hash(JSON.stringify([r.id,m.revision,candidates])));
  sets.set(entity,{ids,line:r.id});
 }
 
 const options:{id:string;event:string;version:string;tool:string;code:string;line:string;observationIds:string[]}[]=[];
 const names:Record<string,string>={read_request:"RECHECK_SOURCE",get_inventory_coverage:"RECHECK_INVENTORY",research_supplier_candidates:"RESEARCH_ALTERNATIVE",read_supplier_reply:"RECHECK_OFFER_TERMS",read_customer_acceptance:"RECHECK_SOURCE",rank_supplier_candidates:"RECHECK_CONTACT_EVIDENCE"};
 for(const {ids,line} of [...sets.values()].slice(0,2))for(const op of f.operations){const e=f.events.find(x=>x.id===op.eventId),code=names[op.spec.name];if(!e||e.id!==active.id||!code||op.effect==="outbound"||options.length>=12)continue;
  const id="a"+hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,e.id,e.version,line,op.spec.name])).slice(0,16);
  options.push({id,event:e.id,version:e.version,tool:e.lane+"_"+op.spec.name,code,line,observationIds:ids.slice(0,8)});}
 const snapshotVersion=hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,observations,options]));
 const candidates:GovernorCandidate[]=options.map(x=>({id:x.id,code:x.code,snapshotVersion,observationIds:x.observationIds}));
 return {snapshotVersion,trigger,observations,candidates,options};
}
