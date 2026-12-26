import type {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {parseJson} from "../json";
import {publicLeadUrl} from "../workflow/sourcing-discovery-display";
import type {AdapterContext,AdapterResult,SourcingCandidate} from "../sourcing/types";
import {enrichCandidatesWithPublicContacts} from "../sourcing/adapters/web";
import {verifiedPageKey} from "../unattended/outreachShortlist";
import {isCurrentWebEvidenceTime} from "../unattended/officialEvidenceFreshness";
type HostedReader=Pick<Prisma.TransactionClient,"appSetting"|"aiUsage">;
type HostedReceipt={status?:string;usage?:string;responseId?:string;sourceVersion?:string;enquiryId?:string;lineIds?:string[];terms?:string[];strategy?:string;attempt?:number;sources?:{url:string;domain:string;retrievedAt:string}[];prior?:{baseKey?:string;baseDigest?:string;usage?:string;responseId?:string}};
/** Cached child evidence must still identify its original immutable authorized
 * receipt, exact scope, both provider usage records and current line pointers. */
export async function verifyHostedAlternateChild(c:HostedReader,org:string,enquiryId:string,version:string,key:string,s:HostedReceipt){
 const p=s.prior,lines=s.lineIds,terms=s.terms;
 if(!p?.baseKey||!p.baseDigest||s.status!=="OBSERVED"||s.strategy!=="distribution"||s.attempt!==2||s.enquiryId!==enquiryId||s.sourceVersion!==version||!s.usage||!s.responseId||!Array.isArray(lines)||!lines.length||lines.length>20||new Set(lines).size!==lines.length||!Array.isArray(terms)||!terms.length||terms.length>4)return false;
 const baseKey="procurement.web.v1:"+digest([org,enquiryId,version,terms,lines]);
 if(p.baseKey!==baseKey||key!=="procurement.web.v1:"+digest([baseKey,"distribution"]))return false;
 const raw=await c.appSetting.findFirst({where:{organizationId:org,key:baseKey},select:{value:true}});
 if(!raw||digest(raw.value)!==p.baseDigest)return false;
 const base=parseJson<HostedReceipt>(raw.value,{});
 if(base.status!=="OBSERVED"||base.strategy!=="catalogue"||base.attempt!==1||base.enquiryId!==enquiryId||base.sourceVersion!==version||!base.usage||base.usage===s.usage||base.usage!==p.usage||!base.responseId||base.responseId!==p.responseId||JSON.stringify(base.lineIds)!==JSON.stringify(lines)||JSON.stringify(base.terms)!==JSON.stringify(terms)||!Array.isArray(base.sources)||!base.sources.length||!Array.isArray(s.sources)||!s.sources.length)return false;
 if(await c.aiUsage.count({where:{organizationId:org,enquiryId,id:{in:[base.usage,s.usage]},jobType:"procurement.web.responses",provider:"openai",success:true}})!==2)return false;
 for(const id of lines){const pointer=parseJson<{key?:string;baseKey?:string;baseDigest?:string}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.web.line.v1:"+digest([enquiryId,version,id])},select:{value:true}}))?.value??null,{});
  if(pointer.key!==key||pointer.baseKey!==baseKey||pointer.baseDigest!==p.baseDigest)return false;
 }
 return true;
}
export async function linkedPublicCatalogueReceipt(c:Pick<Prisma.TransactionClient,"appSetting"|"aiUsage">,org:string,enquiryId:string,version:string,id:string){
 const h=createHash("sha256").update(JSON.stringify([enquiryId,version,id])).digest("hex");
 const p=parseJson<{key?:string;baseKey?:string;baseDigest?:string}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.web.line.v1:"+h}}))?.value??null,{});
 if(!p.key||!/^procurement\.web\.v1:[a-f0-9]{64}$/.test(p.key))return null;
 const s=parseJson<HostedReceipt>((await c.appSetting.findFirst({where:{organizationId:org,key:p.key}}))?.value??null,{});
 if(s.status!=="OBSERVED"||s.enquiryId!==enquiryId||s.sourceVersion!==version||!s.usage||!s.lineIds?.includes(id)||!Array.isArray(s.sources)||!await c.aiUsage.findFirst({where:{organizationId:org,enquiryId,id:s.usage,jobType:"procurement.web.responses",success:true},select:{id:true}}))return null;
 const expectedBase=Array.isArray(s.terms)&&Array.isArray(s.lineIds)?"procurement.web.v1:"+digest([org,enquiryId,version,s.terms,s.lineIds]):null;
 if((p.baseKey||p.baseDigest||s.prior?.baseKey||expectedBase&&p.key!==expectedBase)&&!await verifyHostedAlternateChild(c,org,enquiryId,version,p.key,s))return null;
 const valid=s.sources.filter(v=>{const url=publicLeadUrl(v?.url),age=Date.now()-Date.parse(v?.retrievedAt);return url?.startsWith("https://")&&url===v.url&&new URL(url).hostname===v.domain&&age>=0&&age<86400000});
 return {key:p.key,usage:s.usage,sourceVersion:version,enquiryId,lineIds:s.lineIds,attempt:s.attempt,strategy:s.strategy,sources:s.sources,urls:[...new Set(valid.map(x=>x.url))].slice(0,6)};
}
export async function linkedPublicCatalogues(c:Pick<Prisma.TransactionClient,"appSetting"|"aiUsage">,org:string,enquiryId:string,version:string,id:string){
 return (await linkedPublicCatalogueReceipt(c,org,enquiryId,version,id))?.urls??[];
}
export type CompletedHostedInspection={urls:string[];observedAt:string[]};
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
async function currentNegativeProof(tx:Prisma.TransactionClient,org:string,enquiryId:string,sourceId:string,version:string,id:string,expectedKey?:string){
 const receipt=await linkedPublicCatalogueReceipt(tx,org,enquiryId,version,id);
 if(!receipt||receipt.strategy!=="catalogue"||receipt.attempt!==1||expectedKey&&receipt.key!==expectedKey||receipt.sources.length>6||receipt.sources.length!==receipt.urls.length||!receipt.urls.length)return null;
 const line=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id,retiredAt:null,sourceKey:{startsWith:"responses:"+sourceId+":"}},select:{id:true}});
 const row=await tx.sourcingDiscoveryLine.findFirst({where:{organizationId:org,enquiryId,enquiryItemId:id,status:"DONE"},select:{resultJson:true,completedAt:true}});
 const result=parseJson<{action?:string;qualified?:unknown[];providerOutcome?:unknown;completedHostedInspection?:CompletedHostedInspection}>(row?.resultJson??null,{}),proof=result.completedHostedInspection,now=new Date();
 if(!line||!row?.completedAt||result.action!=="DISCOVER"||!Array.isArray(result.qualified)||result.qualified.length||result.providerOutcome!=null||!proof||JSON.stringify(proof.urls)!==JSON.stringify(receipt.urls)||!Array.isArray(proof.observedAt)||proof.observedAt.length!==receipt.urls.length||!proof.observedAt.every(at=>isCurrentWebEvidenceTime(new Date(at),now))||await tx.sourcingCandidateEvidence.count({where:{organizationId:org,enquiryId,enquiryItemId:id,qualified:true}})>0)return null;
 const key="procurement.web.negative.v1:"+digest([org,enquiryId,version,receipt.key,receipt.usage,id]);
 const value=JSON.stringify({sourceId,version,id,baseKey:receipt.key,usage:receipt.usage,sourcesDigest:digest(receipt.sources),discoveryDigest:digest([row.resultJson,row.completedAt.toISOString()]),kind:"COMPLETE_HOSTED_NO_QUALIFIED"});
 return {key,value,receipt,proof};
}
/** Called only after the actual just-completed native discovery tool. */
export async function recordCompletedHostedNegative(tx:Prisma.TransactionClient,org:string,enquiryId:string,sourceId:string,version:string,id:string,inspection:CompletedHostedInspection,expectedKey:string){
 const exact=await currentNegativeProof(tx,org,enquiryId,sourceId,version,id,expectedKey);
 if(!exact||JSON.stringify(inspection)!==JSON.stringify(exact.proof))return false;
 const old=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:exact.key}}});
 if(old)return old.value===exact.value;
 await tx.appSetting.create({data:{organizationId:org,key:exact.key,value:exact.value}});return true;
}
/** All original lines must independently have a fresh, immutable negative
 * receipt. This cannot authorize a supplier recipient or commercial action. */
export async function hasCompletedHostedNegativeGroup(tx:Prisma.TransactionClient,org:string,enquiryId:string,sourceId:string,version:string,lineIds:string[],baseKey:string){
 for(const id of lineIds){const exact=await currentNegativeProof(tx,org,enquiryId,sourceId,version,id,baseKey);
  if(!exact||JSON.stringify(exact.receipt.lineIds)!==JSON.stringify(lineIds)||(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:exact.key}},select:{value:true}}))?.value!==exact.value)return false;
 }
 return true;
}
export async function inspectHostedListings(urls:readonly string[],context:AdapterContext):Promise<AdapterResult & {completedHostedInspection?:CompletedHostedInspection}>{
 const candidates:SourcingCandidate[]=urls.slice(0,6).map(url=>({adapter:"hosted-responses",sourceUrl:url,supplierName:new URL(url).hostname,title:new URL(url).hostname,retrievedAt:new Date()}));
 await enrichCandidatesWithPublicContacts(candidates,context);
 // OK is the adapter return, not proof every independent page was checked.
 // A completed negative requires current first-party source and contact
 // observations for every exact admitted URL, with no skipped/failed pages.
 const now=new Date(),observedAt:string[]=[];
 const complete=urls.length>0&&urls.length<=6&&candidates.length===urls.length&&candidates.every((candidate,i)=>{
  const e=candidate.evidence as {firstPartyListing?:{sourceUrl?:string;text?:string;observedAt?:string};publicContacts?:{siteStatus?:string;contactCheckStatus?:string;pagesFetched?:number;pageAttempts?:number}}|undefined,l=e?.firstPartyListing,p=e?.publicContacts;
  const at=l?.observedAt;
  if(!at||!l?.text?.trim()||verifiedPageKey(l.sourceUrl)!==verifiedPageKey(urls[i])||!isCurrentWebEvidenceTime(new Date(at),now)||p?.siteStatus!=="OK"||p.contactCheckStatus!=="CHECKED"||!p.pagesFetched||p.pageAttempts!==p.pagesFetched)return false;
  observedAt.push(at);return true;
 });
 return {adapter:"hosted-responses",label:"Independent first-party contact and product check",status:"OK",candidates,queries:[],...(complete?{completedHostedInspection:{urls:[...urls],observedAt}}:{})};
}
