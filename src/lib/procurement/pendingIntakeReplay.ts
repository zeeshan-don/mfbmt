import type {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {readVerifiedWaitingSalesConsent,readVerifiedPausedSalesConsent} from "./existingTenantIntakePolicy";
import {parseJson} from "../json";
type Tx=Prisma.TransactionClient;
const prefix="procurement.pending-sales.v1:";
const finished="procurement.pending-sales.result.v1:";
const daily="procurement.pending-sales.daily.v1:";
export const waitingSalesReason="Operations: company processing authority has not been provisioned. No alternate processor was used.";
export const waitingPausedSalesReason="Operations: this new verified Sales message is retained until separately authorized read-only processing during the current pause.";
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const marker=z.object({v:z.literal(1),kind:z.enum(["WAITING_POLICY","WAITING_PAUSE"]),pauseScope:z.object({pausedAt:z.string().datetime(),policyDigest:digest}).strict().optional(),org:z.string(),sourceId:z.string(),contactId:z.string(),fingerprint:digest,mailboxDigest:digest,connectionId:z.string(),sourceCreatedAt:z.string().datetime(),capturedAt:z.string().datetime()}).strict();
export type PendingSalesMarker=z.infer<typeof marker>;
export const pendingSalesKey=(id:string)=>prefix+id;
export const finishedPendingSalesKey=(id:string)=>finished+id;
export const mailboxIdentityDigest=(mailbox:string)=>createHash("sha256").update(mailbox.trim().toLowerCase()).digest("hex");

export async function recordPendingSalesHold(tx:Tx,m:Omit<PendingSalesMarker,"v"|"capturedAt">){
 // Caller holds organization and source locks, verified the actual adapter receipt and
 // transitioned previously unclassified new matter solely for absent company policy.
 const record=marker.parse({...m,v:1,capturedAt:new Date().toISOString()});if((record.kind==="WAITING_PAUSE")!==!!record.pauseScope)return false;
 if(await requireTenantId()!==record.org||!nativeIntakeEnabled())return false;
 if(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:record.org,key:finishedPendingSalesKey(record.sourceId)}}}))return false;
 const created=await tx.appSetting.createMany({data:[{organizationId:record.org,key:pendingSalesKey(record.sourceId),value:JSON.stringify(record)}],skipDuplicates:true});
 return created.count===1;
}
export async function readPendingSalesHold(tx:Tx,org:string,id:string){
 const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:pendingSalesKey(id)}}});
 const m=marker.safeParse(parseJson(row?.value??null,null));
 return m.success&&m.data.org===org&&m.data.sourceId===id?{marker:m.data,row}:null;
}
export async function sealPendingSalesHold(tx:Tx,org:string,id:string,expectedValue:string,result:{state:"RELEASED";enquiryId:string}|{state:"STALE"}){
 const key=finishedPendingSalesKey(id);
 await tx.appSetting.create({data:{organizationId:org,key,value:JSON.stringify({v:1,...result,markerDigest:createHash("sha256").update(expectedValue).digest("hex"),sealedAt:new Date().toISOString()})}});
 const deleted=await tx.appSetting.deleteMany({where:{organizationId:org,key:pendingSalesKey(id),value:expectedValue}});
 if(deleted.count!==1)throw Error("PENDING_SALES_MARKER_CHANGED");
}
/** At most four replay candidates per scheduling pass and twenty admissions per UTC day.
 * No provider/model/transport calls. An ordinary broad pause remains a hard stop;
 * only a separate signed read-only pause receipt can admit the same Sales source.
 * The durable neutral case owns any later processing; replay never elects the legacy path. */
export async function drainPendingSalesReadOnly(org:string){
 if(!nativeIntakeEnabled()||org!==await requireTenantId())return {released:0,stale:0};
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  const sourcing=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}});
  if(sourcing?.commercialWorkflow!=="OWNER_APPROVAL")return {released:0,stale:0};
  // Cheap marker lookup before checking an owner receipt/decrypting mailbox setup.
  if(!await tx.appSetting.findFirst({where:{organizationId:org,key:{startsWith:prefix}},select:{key:true}}))return {released:0,stale:0};
  const waiting=await readVerifiedWaitingSalesConsent(tx,org);
  const paused=sourcing.pausedAt?await readVerifiedPausedSalesConsent(tx,org):null;
  const pausedCurrent=!!paused&&!!sourcing.pausedAt&&paused.pausedAt===sourcing.pausedAt.toISOString();
  const allowWaiting=!!waiting&&(!sourcing.pausedAt||(pausedCurrent&&paused!.waitingSalesIntake===true&&paused!.actorId===waiting.actorId&&paused!.mailbox===waiting.mailbox&&paused!.policyDigest===waiting.policyDigest));
  const kinds=[...(allowWaiting?["WAITING_POLICY"]:[]),...(pausedCurrent&&paused!.waitingDuringPause===true?["WAITING_PAUSE"]:[])];
  const clauses:Prisma.AppSettingWhereInput[]=kinds.map(kind=>({value:{contains:JSON.stringify({kind}).slice(1,-1)}}));
  // A retired pause epoch is never silently treated as approval; seal its own
  // tagged old waits once even if no new paused receipt can authorize them.
  clauses.push({AND:[{value:{contains:'"kind":"WAITING_PAUSE"'}},...(sourcing.pausedAt?[{value:{not:{contains:JSON.stringify({pausedAt:sourcing.pausedAt.toISOString()}).slice(1,-1)}}}]:[])]});
  const keys=await tx.appSetting.findMany({where:{organizationId:org,key:{startsWith:prefix},OR:clauses},orderBy:[{updatedAt:"asc"},{key:"asc"}],take:4,select:{key:true,value:true}});
  const dayKey=daily+new Date().toISOString().slice(0,10),row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:dayKey}}}),used=Number(row?.value??"0");
  if(!Number.isInteger(used)||used<0||used>=20)return{released:0,stale:0};
  const {replayMarkedSalesSource}=await import("./caseTriage");
  let released=0,stale=0;
  for(const key of keys){
   if(used+released>=20)break;
   const m=marker.safeParse(parseJson(key.value,null)),id=key.key.slice(prefix.length);
   if(!m.success||m.data.sourceId!==id||m.data.org!==org){await sealPendingSalesHold(tx,org,id,key.value,{state:"STALE"});stale++;continue;} // corrupt receipts never grant authority or block later candidates
   const result=await replayMarkedSalesSource(tx,org,m.data);
   if(result===null)continue;
   if(result.state==="RELEASED")released++;else stale++;
   await sealPendingSalesHold(tx,org,id,key.value,result);
  }
  if(released)await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:dayKey}},create:{organizationId:org,key:dayKey,value:String(used+released)},update:{value:String(used+released)}});
  return {released,stale};
 },{isolationLevel:"Serializable",timeout:45000});
}
