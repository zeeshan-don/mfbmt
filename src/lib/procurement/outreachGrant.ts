import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {parseJson} from "../json";
import {currentDurableOutreachGrant,durablePlanningScope,durableOutreachPermittedEnvironment} from "./durableOutreachGrant";
const email=z.string().email().max(254).regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+$/);
const grant=z.object({id:z.string().regex(/^[A-Za-z0-9_-]{12,96}$/),organizationId:z.string().min(1),enquiryId:z.string().min(1),sender:email,recipients:z.array(email).min(1).max(12),kinds:z.array(z.enum(["RFQ_INITIAL","NEGOTIATION"])).min(1).max(2),notBefore:z.string().datetime(),expires:z.string().datetime()}).strict();
export function outreachScope(org:string,enquiryId:string,kind:string,recipient?:string,sender?:string|null, now=Date.now()){
 if(process.env.ARGUS_TRANSPORT==="recording")return "recording";
 if(process.env.NODE_ENV==="test"||process.env.ARGUS_TRANSPORT!=="live")return null;
 const v=grant.safeParse(parseJson<unknown>(process.env.ARGUS_RESPONSES_OUTREACH_GRANT??"",null));if(!v.success)return null;
 const g=v.data,start=Date.parse(g.notBefore),end=Date.parse(g.expires);
 if(g.organizationId!==org||g.enquiryId!==enquiryId||!g.kinds.some(k=>k===kind)||start>now||end<=now||end-start>86400000||(recipient!==undefined&&!g.recipients.includes(recipient.trim().toLowerCase()))||(sender!==undefined&&g.sender!==sender?.trim().toLowerCase()))return null;
 return g.id;
}
async function currentExplicitOutreachGrant(c:Pick<Prisma.TransactionClient,"appSetting"|"mailboxConnection">,org:string,enquiryId:string,kind:string,recipient?:string,sender?:string|null){
 const id=outreachScope(org,enquiryId,kind,recipient,sender);if(!id||id==="recording")return id;
 const p=parseJson<{enabled?:boolean;processor?:string;allowNonbindingRfq?:boolean;allowProcurementText?:boolean;procurementMailbox?:string;liveOutreachGrant?:string}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,{});
 if(!p.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowNonbindingRfq||!p.procurementMailbox||p.liveOutreachGrant!==id||(kind==="NEGOTIATION"&&!p.allowProcurementText)||!outreachScope(org,enquiryId,kind,recipient,p.procurementMailbox))return null;
 const box=await c.mailboxConnection.findFirst({where:{organizationId:org,status:"CONNECTED",role:"PROCUREMENT",address:{equals:p.procurementMailbox,mode:"insensitive"}},select:{id:true}});
 return box?id:null;
}

/** Existing explicit trial scope has precedence; an invalid trial never widens to standing policy. */
export async function currentOutreachGrant(c:Prisma.TransactionClient,org:string,enquiryId:string,kind:string,recipient?:string,sender?:string|null){
 if(kind==="REMINDER")return (await import("./nativeSupplierReminder")).currentNativeReminderGrant(c,org,enquiryId,recipient,sender);
 if(kind==="CLARIFICATION")return (await(await import("./nativePreliminaryOptions")).validatePreliminaryDispatch(c,{org,enquiryId,recipient,sender}))?.grant.id??null;
 if(!durableOutreachPermittedEnvironment())return currentExplicitOutreachGrant(c,org,enquiryId,kind,recipient,sender);
 return currentDurableOutreachGrant(c,org,enquiryId,kind,recipient,sender);
}
/** A planning scope is not a send grant. No side effect may use this token. */
export async function outreachPlanningAllowed(c:Prisma.TransactionClient,org:string,enquiryId:string,kind:string,recipient?:string,sender?:string|null){
 if(kind==="CLARIFICATION")return (await(await import("./nativePreliminaryOptions")).validatePreliminaryDispatch(c,{org,enquiryId,recipient,sender}))?.grant.id??null;
 if(!durableOutreachPermittedEnvironment())return currentExplicitOutreachGrant(c,org,enquiryId,kind,recipient,sender);
 return durablePlanningScope(c,org,enquiryId,kind,recipient,sender);
}
