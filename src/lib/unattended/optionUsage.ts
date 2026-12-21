import { createHash, randomUUID } from "node:crypto";
import { db } from "../db";
import { parseJson } from "../json";
import { getTenantId, requireTenantId } from "../tenant";

export const optionUsageEventType = "discovery.option_provider_usage.v1";
const MAX_EVENTS = 5000;
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const isHash=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const token=(s:unknown):s is string=>typeof s==="string"&&/^[a-zA-Z0-9_-]{1,120}$/.test(s);
const natural=(x:unknown,max:number):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0&&x<=max;

type Observation = {
  version:1; operation:string; enquiryItemId:string; sourceMessageId:string;
  sourceBodyHash:string; sourceLineKey:string; phase:"INITIAL"|"RECOVERY";
  providerRequests:number|null; reusedProviderResponses:number|null; requestLimit:number;
};
type Envelope = {id:string;organizationId:string;enquiryId:string|null;payloadJson:string;createdAt:Date};
const sourceLineDigest=(tenant:string,message:string,lineKey:string)=>digest(JSON.stringify([tenant,message,lineKey]));
const eventId=(e:Omit<Envelope,"id">)=>"optusage_"+digest(JSON.stringify([e.organizationId,e.enquiryId,e.createdAt.toISOString(),e.payloadJson]));

function decode(input:Envelope){
  if (!token(input.organizationId)||!token(input.enquiryId)||!Number.isFinite(input.createdAt.getTime())||
      input.payloadJson.length>2048||input.id!==eventId(input)) return null;
  const p=parseJson<Observation|null>(input.payloadJson,null);
  if (!p||p.version!==1||!token(p.operation)||!token(p.enquiryItemId)||!token(p.sourceMessageId)||
      !isHash(p.sourceBodyHash)||!isHash(p.sourceLineKey)||!["INITIAL","RECOVERY"].includes(p.phase)||
      !natural(p.requestLimit,6)||(p.phase==="RECOVERY"&&p.requestLimit>1)||
      (p.providerRequests===null)!==(p.reusedProviderResponses===null)||
      (p.providerRequests!==null&&(!natural(p.providerRequests,6)||!natural(p.reusedProviderResponses,6)))) return null;
  return p;
}

/** Usage-only append from a server-owned adapter invocation. The event key
 * protects scope/record integrity on replay, not authenticity of a provider's
 * invoice. No buyer wording, contact, URLs, keys, prices or offers are stored. */
export async function recordOptionProviderUsage(i:{
  organizationId:string;enquiryId:string;enquiryItemId:string;sourceMessageId:string;sourceKey:string;sourceBodyHash:string;
  phase:Observation["phase"];providerRequests:number|null;reusedProviderResponses:number|null;requestLimit:number;
}) {
  if (getTenantId()!==i.organizationId||!i.sourceKey||i.sourceKey.length>600) return;
  const p:Observation={
    version:1,operation:randomUUID(),enquiryItemId:i.enquiryItemId,sourceMessageId:i.sourceMessageId,
    sourceBodyHash:i.sourceBodyHash,sourceLineKey:sourceLineDigest(i.organizationId,i.sourceMessageId,i.sourceKey),
    phase:i.phase,providerRequests:i.providerRequests,reusedProviderResponses:i.reusedProviderResponses,requestLimit:i.requestLimit,
  };
  const base={organizationId:i.organizationId,enquiryId:i.enquiryId,createdAt:new Date(),payloadJson:JSON.stringify(p)};
  const e={...base,id:eventId(base)};
  if (!decode(e)) return;
  await db.sourcingEvent.createMany({data:[{...e,type:optionUsageEventType}],skipDuplicates:true});
}

export type OptionUsageSummary = {
  recordedOperations:number; measuredOperations:number; providerRequests:number|null; reusedProviderResponses:number|null;
  recoveryProviderRequests:number|null; unknownOperations:number; incomplete:boolean;
};

export async function loadOptionProviderUsage(i:{organizationId?:string;enquiryId?:string;since?:Date;until?:Date}={})
:Promise<OptionUsageSummary|null> {
  const tenant=await requireTenantId();
  if (i.organizationId&&i.organizationId!==tenant) return null;
  const rows=await db.sourcingEvent.findMany({where:{
    organizationId:tenant,type:optionUsageEventType,
    ...(i.enquiryId?{enquiryId:i.enquiryId}:{}),
    ...(i.since||i.until?{createdAt:{gte:i.since,lt:i.until}}:{}),
  },select:{id:true,organizationId:true,enquiryId:true,payloadJson:true,createdAt:true},
    orderBy:[{createdAt:"desc"},{id:"asc"}],take:MAX_EVENTS+1});
  if (!rows.length) return null;
  const decoded=rows.slice(0,MAX_EVENTS).flatMap(row=> {
    const p=decode(row);return p&&row.organizationId===tenant&&(!i.enquiryId||i.enquiryId===row.enquiryId)?[{row,p}]:[];
  });
  const [lines,messages]=await Promise.all([
    db.enquiryItem.findMany({where:{organizationId:tenant,id:{in:[...new Set(decoded.map(x=>x.p.enquiryItemId))]}},
      select:{id:true,enquiryId:true,sourceKey:true}}),
    db.message.findMany({where:{organizationId:tenant,id:{in:[...new Set(decoded.map(x=>x.p.sourceMessageId))]},channel:"EMAIL",direction:"INBOUND"},
      select:{id:true,enquiryId:true,bodyHash:true}}),
  ]);
  const byLine=new Map(lines.map(l=>[l.id,l])),byMessage=new Map(messages.map(m=>[m.id,m]));
  const seen=new Set<string>();
  const output:OptionUsageSummary={recordedOperations:0,measuredOperations:0,providerRequests:null,reusedProviderResponses:null,
    recoveryProviderRequests:null,unknownOperations:0,incomplete:rows.length>MAX_EVENTS||decoded.length!==Math.min(rows.length,MAX_EVENTS)};
  for (const {row,p} of decoded) {
    const line=byLine.get(p.enquiryItemId),message=byMessage.get(p.sourceMessageId);
    if (!line?.sourceKey||line.enquiryId!==row.enquiryId||!message||message.enquiryId!==row.enquiryId||message.bodyHash!==p.sourceBodyHash||
        sourceLineDigest(tenant,message.id,line.sourceKey)!==p.sourceLineKey||seen.has(p.operation)) {
      output.incomplete=true;
      continue;
    }
    seen.add(p.operation);output.recordedOperations++;
    if (p.providerRequests===null||p.reusedProviderResponses===null) {
      output.unknownOperations++;output.incomplete=true;continue;
    }
    output.measuredOperations++;
    output.providerRequests=(output.providerRequests??0)+p.providerRequests;
    output.reusedProviderResponses=(output.reusedProviderResponses??0)+p.reusedProviderResponses;
    output.recoveryProviderRequests=(output.recoveryProviderRequests??0)+(p.phase==="RECOVERY"?p.providerRequests:0);
  }
  return output;
}
