import type {Prisma} from "@prisma/client";
import {parseJson} from "../json";

/** Durable processor ownership, not permission to send, spend, or bypass pause.
 * A pre-cutover V1 ledger alone, a pending neutral receipt, a stale/malformed
 * ledger, and a foreign or archived enquiry are not an active V2 case. */
export async function isActiveV2Case(tx:Prisma.TransactionClient,tenant:string,enquiryId:string):Promise<boolean>{
 if(!tenant||!enquiryId)return false;
 const [row,old,enquiry]=await Promise.all([
  tx.appSetting.findUnique({where:{organizationId_key:{organizationId:tenant,key:"procurement.case.v2:"+enquiryId}},select:{value:true}}),
  tx.appSetting.findUnique({where:{organizationId_key:{organizationId:tenant,key:"procurement.agent.run.v1:"+enquiryId}},select:{value:true}}),
  tx.enquiry.findFirst({where:{organizationId:tenant,id:enquiryId,archivedAt:null},select:{id:true}}),
 ]);
 if(!row||!old||!enquiry)return false;
 const m=parseJson<{version?:unknown;revision?:number;calls?:number;charge?:number;history?:unknown;last?:unknown}|null>(row.value,null);
 const v1=(await import("./responsesAgent")).decodeExistingResponsesState(old.value);
 return !!m&&!!v1&&typeof m.version==="string"&&/^[a-f0-9]{64}$/.test(m.version)&&m.version===v1.sourceVersion&&
  Array.isArray(m.history)&&Number.isSafeInteger(m.revision)&&m.revision!>=0&&Number.isSafeInteger(m.calls)&&m.calls!>=0&&
  typeof m.charge==="number"&&Number.isFinite(m.charge)&&m.charge>=0&&typeof m.last==="string";
}
