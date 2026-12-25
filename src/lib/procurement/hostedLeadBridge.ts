import type {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {parseJson} from "../json";
import {publicLeadUrl} from "../workflow/sourcing-discovery-display";
import type {AdapterContext,AdapterResult,SourcingCandidate} from "../sourcing/types";
import {enrichCandidatesWithPublicContacts} from "../sourcing/adapters/web";
export async function linkedPublicCatalogues(c:Pick<Prisma.TransactionClient,"appSetting"|"aiUsage">,org:string,enquiryId:string,version:string,id:string){
 const h=createHash("sha256").update(JSON.stringify([enquiryId,version,id])).digest("hex");
 const p=parseJson<{key?:string}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.web.line.v1:"+h}}))?.value??null,{});
 if(!p.key||!/^procurement\.web\.v1:[a-f0-9]{64}$/.test(p.key))return [];
 const s=parseJson<{status?:string;usage?:string;sourceVersion?:string;enquiryId?:string;lineIds?:string[];sources?:{url:string;domain:string;retrievedAt:string}[]}>((await c.appSetting.findFirst({where:{organizationId:org,key:p.key}}))?.value??null,{});
 if(s.status!=="OBSERVED"||s.enquiryId!==enquiryId||s.sourceVersion!==version||!s.usage||!s.lineIds?.includes(id)||!Array.isArray(s.sources)||!await c.aiUsage.findFirst({where:{organizationId:org,enquiryId,id:s.usage,jobType:"procurement.web.responses",success:true},select:{id:true}}))return [];
 const valid=s.sources.filter(v=>{const url=publicLeadUrl(v?.url),age=Date.now()-Date.parse(v?.retrievedAt);return url?.startsWith("https://")&&url===v.url&&new URL(url).hostname===v.domain&&age>=0&&age<86400000});
 return [...new Set(valid.map(x=>x.url))].slice(0,6);
}
export async function inspectHostedListings(urls:readonly string[],context:AdapterContext):Promise<AdapterResult>{
 const candidates:SourcingCandidate[]=urls.slice(0,6).map(url=>({adapter:"hosted-responses",sourceUrl:url,supplierName:new URL(url).hostname,title:new URL(url).hostname,retrievedAt:new Date()}));
 await enrichCandidatesWithPublicContacts(candidates,context);
 return {adapter:"hosted-responses",label:"Independent first-party contact and product check",status:"OK",candidates,queries:[]};
}
