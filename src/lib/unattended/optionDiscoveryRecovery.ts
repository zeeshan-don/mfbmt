import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson,stringifyJson } from "../json";
import { getTenantId } from "../tenant";
import { enqueueJob } from "../workflow/jobs";
import { sourcingNow } from "./clock";
import { collectSourceOptionsObservations,optionsDiscoveryAllowed,readSourceOptionForDiscovery } from "./vendorOptionsDiscovery";
import type { RequestedOptions } from "../workflow/sourceBackedOptions";

type Policy=Parameters<typeof optionsDiscoveryAllowed>[0];
export const optionRetryTimer={after(now:Date){return new Date(now.getTime()+15*60_000);}};
function budget(p:Policy){
 const cfg=parseJson<Record<string,unknown>|null>(p.escalationJson,null);
 return optionsDiscoveryAllowed(p)&&cfg?.allowFreshSearch!==false&&cfg?.maxOptionSearchRetries===1&&
   typeof cfg.maxSearchQueries==="number"&&Number.isSafeInteger(cfg.maxSearchQueries)&&cfg.maxSearchQueries>=2;
}
type Token={enquiryId:string;enquiryItemId:string;sourceKey:string;sourceBodyHash:string;sourceMessageId:string;policyVersion:string};
const op=(tenant:string,t:Token)=>"option-search-retry:"+createHash("sha256").update(JSON.stringify([tenant,t.enquiryId,t.enquiryItemId,t.sourceMessageId,t.sourceKey,t.sourceBodyHash,t.policyVersion])).digest("hex");
export function optionRecoveryToken(organizationId:string,enquiryId:string,b:RequestedOptions,p:Policy,providerOutcome:string){
 if(p.organizationId!==organizationId||!budget(p)||!["TRANSIENT_PROVIDER_FAILURE","RATE_LIMITED"].includes(providerOutcome))return null;
 return {enquiryId,enquiryItemId:b.lineId,sourceKey:b.sourceKey,sourceBodyHash:b.sourceBodyHash,sourceMessageId:b.sourceMessageId,policyVersion:String(p.version)};
}
export async function enqueueOptionRecovery(c:Prisma.TransactionClient,organizationId:string,token:Token,now:Date){
 return enqueueJob({type:"RETRY_OPTION_DISCOVERY",payload:token,idempotencyKey:op(organizationId,token),maxAttempts:1,runAfter:optionRetryTimer.after(now)},c);
}
/** Recover only the failed options research, never planning, commercial approval or
 * transport. The tenant, original source, current row and effective budget must
 * still agree. A completed retry can never create another retry for this source. */
export async function retryOptionDiscovery(organizationId:string,idempotencyKey:string,payload:Record<string,string>){
 const t:Token={enquiryId:payload.enquiryId,enquiryItemId:payload.enquiryItemId,sourceMessageId:payload.sourceMessageId,
  sourceKey:payload.sourceKey,sourceBodyHash:payload.sourceBodyHash,policyVersion:payload.policyVersion};
 if(getTenantId()!==organizationId||Object.values(t).some(v=>!v)||op(organizationId,t)!==idempotencyKey)return "Source is no longer eligible.";
 const row=await db.sourcingDiscoveryLine.findFirst({where:{organizationId,enquiryId:t.enquiryId,enquiryItemId:t.enquiryItemId}});
 if(!row)return "Original discovery no longer exists.";
 const prev=parseJson<Record<string,unknown>>(row.resultJson,{});
 if(prev.action!=="OPTIONS_DISCOVERY"||prev.retryDisposition!=="SCHEDULED"||prev.retryKey!==idempotencyKey)return "Original result already settled.";
 const compare={id:row.id,organizationId,resultJson:row.resultJson};
 async function end(reason:string){
  await db.sourcingDiscoveryLine.updateMany({where:compare,data:{resultJson:stringifyJson({...prev,retryDisposition:reason})}});
  return reason;
 }
 const p=await db.sourcingPolicy.findFirst({where:{organizationId}});
 if(!p||p.version!==Number(t.policyVersion)||!budget(p))return end("RETRY_INVALIDATED_POLICY");
 const excluded=new Set((await db.excludedContact.findMany({where:{organizationId},select:{identifier:true}})).map(x=>x.identifier.trim().toLowerCase()));
 const now=sourcingNow(),scope={organizationId,enquiryId:t.enquiryId,lineId:t.enquiryItemId,policy:p,excluded,now};
 const source=await readSourceOptionForDiscovery(db,scope);
 if(!source||source.brief.sourceKey!==t.sourceKey||source.brief.sourceMessageId!==t.sourceMessageId||source.brief.sourceBodyHash!==t.sourceBodyHash)return end("RETRY_INVALIDATED_SOURCE");
 const x=await collectSourceOptionsObservations({...scope,source,inventory:source.line,retry:true});
 const covered=x.providerOutcome==="COVERED"&&x.stock?.inventoryStatus==="AVAILABLE";
 const status=covered?"DONE":"SKIPPED",disposition=covered?"COVERED":x.eligible?"RECOVERED":"RETRY_EXHAUSTED";
 await db.sourcingDiscoveryLine.updateMany({where:compare,data:{status,completedAt:now,attempts:{increment:1},
  resultJson:stringifyJson({...prev,action:covered?"NONE":"OPTIONS_DISCOVERY",reason:covered?"Current stock covers the configured SKU.":x.eligible?
   "Current first-party capability and supplier contact verified for nonbinding options.":"The bounded research retry completed without a verified current contact.",
   providerOutcome:x.providerOutcome,optionObservations:x.eligible,shortlist:x.shortlist,researchScope:x.researchScope,
   recoveryProviderUsage:x.providerUsage,retryDisposition:disposition,
   inventoryStatus:x.stock?.inventoryStatus??"UNCHECKED",stockQty:x.stock?.matchedProductId?x.stock.quantityFromStock:null,
   toSource:x.stock?.matchedProductId?x.stock.quantityToSource:null})}});
 return disposition;
}
export const optionRecoveryKey=op;

