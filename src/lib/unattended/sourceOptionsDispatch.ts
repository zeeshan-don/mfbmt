import { persistOptionRebindEvidence } from "./persistOptionRebindEvidence";
import { buildOptionsGroup, groupMeta, hashPacket, planOptionReservations, type OptionMetadata as Meta } from "./sourceOptionsGroup";
import { readOptionReplyRows } from "./sourceOptionsReplyRows";
import { readRecordedAttachmentOptions } from "./sourceOptionsAttachment";
import { resolveOptionInventory } from "./optionInventory";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { sendOutboundOnce } from "../outbound/messages";
import { sourceBackedOptions } from "../workflow/sourceBackedOptions";
import { sourcingNow } from "./clock";
import { prepareSourceOptions, readOptionsDiscoveryObservation, type OptionPacket } from "./sourceOptionsHandoff";
import { hasOfficialOutreachContact, normalizeOutreachEmail } from "./outreachShortlist";
import { exactOfficialObservation } from "./officialEvidenceFreshness";
import { optionSellerCapability } from "./optionSourcingBasis";
import { recordWithNoProvider } from "./transport";
import { negotiationPermission, type SourcingPolicyRecord } from "./policy";
import { optionFollowupText } from "./sourceOptionsFollowup";

export const OPTIONS_REHEARSAL_KIND="SUPPLIER_OPTIONS_REHEARSAL";
export const OPTIONS_RECORDED_NEGOTIATION="SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL";
type Client=Prisma.TransactionClient;
const address=(value:unknown)=>{
 const normalized=normalizeOutreachEmail(value);
 return normalized&&/^[a-z0-9._+-]+@[a-z0-9.-]+\.test$/.test(normalized)?normalized:null;
};
export function sourceOptionsRecordingEnabled() {
 if(process.env.NODE_ENV!=="test"||process.env.ARGUS_RECORD_SOURCE_OPTIONS!=="1"||process.env.ARGUS_TRANSPORT!=="recording")return false;
 try{
  const url=new URL(process.env.DATABASE_URL??"");
  return ["postgres:","postgresql:"].includes(url.protocol)&&["localhost","127.0.0.1","[::1]"].includes(url.hostname)&&
    /^\/[a-z0-9_]*test[a-z0-9_]*$/i.test(url.pathname)&&(url.searchParams.get("schema")??"public")==="public";
 }catch{return false;}
}
function policyOn(p:{pausedAt:Date|null;outreachEnabled:boolean;commercialWorkflow:string;escalationJson:string}) {
 const params=parseJson<{allowSourceOptionsDiscovery?:boolean;allowRecordedSourceOptions?:boolean}|null>(p.escalationJson,null);
 return !p.pausedAt&&p.outreachEnabled&&p.commercialWorkflow==="OWNER_APPROVAL"&&
   params?.allowSourceOptionsDiscovery===true&&params.allowRecordedSourceOptions===true;
}
const excludedAddress=(email:string,excluded:ReadonlySet<string>)=>{
 const domain=email.split("@")[1];
 return excluded.has(email)||excluded.has(domain)||excluded.has("@"+domain);
};
function mailboxForRehearsal(row:{status:string;address:string;provider:string;configJson:string}|null){
 if(!row||row.status!=="CONNECTED"||!address(row.address))return null;
 const config=parseJson<{sendingEnabled?:boolean;grantedScopes?:string[];accountEmail?:string}|null>(row.configJson,null);
 const grant=row.provider==="GMAIL"?"https://www.googleapis.com/auth/gmail.send":row.provider==="MICROSOFT365"?"Mail.Send":null;
 if(!grant||!config||config.sendingEnabled!==true||!Array.isArray(config.grantedScopes)||!config.grantedScopes.includes(grant)||
    (row.provider==="GMAIL"&&address(config.accountEmail)!==address(row.address)))return null;
 return {address:address(row.address)!,provider:row.provider};
}
async function currentPackets(c:Client,organizationId:string,enquiryId:string) {
 const now=sourcingNow();
 const [p,enquiry,mailboxRow,excludedRows]=await Promise.all([
   c.sourcingPolicy.findFirst({where:{organizationId}}),
   c.enquiry.findFirst({where:{id:enquiryId,organizationId},include:{items:{where:{organizationId,retiredAt:null},
     orderBy:[{lineNo:"asc"},{id:"asc"}],take:501}}}),
   c.mailboxConnection.findFirst({where:{organizationId,role:"PROCUREMENT"},select:{status:true,address:true,provider:true,configJson:true}}),
   c.excludedContact.findMany({where:{organizationId},select:{identifier:true}}),
 ]);
 const mailbox=mailboxForRehearsal(mailboxRow);
 if(!p||!policyOn(p)||!mailbox||!enquiry?.contactId||enquiry.items.length>500)return [];
 const policy=p as unknown as SourcingPolicyRecord;
 const excluded=new Set(excludedRows.map(r=>r.identifier.trim().toLowerCase()));
 if(excludedAddress(mailbox.address,excluded))return [];
 const [message,buyer,observations]=await Promise.all([
   c.message.findFirst({where:{organizationId,enquiryId,channel:"EMAIL",direction:"INBOUND"},
    select:{id:true,organizationId:true,enquiryId:true,channel:true,direction:true,classification:true,subject:true,bodyHash:true,rawMeta:true,
      bodyRetained:true,body:true,bodyTablesJson:true,fromAddress:true,_count:{select:{attachments:true}}}}),
   c.contact.findFirst({where:{id:enquiry.contactId,organizationId,kind:"CUSTOMER"},select:{email:true,organizationId:true,kind:true}}),
   c.sourcingCandidateEvidence.findMany({where:{organizationId,enquiryId,source:"OPTIONS_DISCOVERY",qualified:false,supplierId:{not:null}},
     select:{id:true,organizationId:true,enquiryId:true,enquiryItemId:true,supplierId:true,source:true,qualified:true,evidenceJson:true},
     orderBy:[{createdAt:"desc"},{id:"asc"}],take:250}),
 ]);
 const buyerAddress=address(message?.fromAddress);
 if(!buyerAddress||!observations.length)return [];
 const source={enquiry,message,buyer,lines:enquiry.items,now,excluded:excludedAddress(buyerAddress,excluded)};
 const briefs=sourceBackedOptions(source);
 if(!briefs.size)return [];
 const suppliers=await c.supplier.findMany({where:{organizationId,id:{in:[...new Set(observations.flatMap(r=>r.supplierId?[r.supplierId]:[]))]}},
   select:{id:true,organizationId:true,name:true,notes:true,domain:true,website:true,email:true,status:true,identityStatus:true,doNotContact:true,bouncedAt:true,isDemo:true,
     contacts:{where:{organizationId},select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]}}});
 const keys=[...briefs.values()].map(b=>b.sourceKey);
 const siblingRows=await c.enquiryItem.findMany({where:{organizationId,enquiryId,sourceKey:{in:keys}},select:{id:true,sourceKey:true}});
 const itemIds=siblingRows.map(r=>r.id),keyById=new Map(siblingRows.map(r=>[r.id,r.sourceKey]));
 const [legacy,round,manual]=await Promise.all([
   c.supplierThreadLine.findMany({where:{organizationId,enquiryItemId:{in:itemIds},thread:{organizationId,enquiryId}},select:{enquiryItemId:true}}),
   c.sourcingBatchLineAllocation.findMany({where:{organizationId,enquiryId,enquiryItemId:{in:itemIds}},select:{enquiryItemId:true}}),
   c.supplierQuote.findMany({where:{organizationId,enquiryItemId:{in:itemIds}},select:{enquiryItemId:true}}),
 ]);
 // Do not consume an extra contact if any normal path has already reserved this source line.
 const exactReserved=new Set([...legacy,...round,...manual].map(r=>r.enquiryItemId?keyById.get(r.enquiryItemId):null));
 const byId=new Map(suppliers.map(s=>[s.id,s]));
 const inventory=enquiry.items;
 const packets=new Map<string,OptionPacket>();
 for(const observationRow of observations){
  const observation=readOptionsDiscoveryObservation(observationRow),brief=briefs.get(observationRow.enquiryItemId);
  const item=inventory.find(i=>i.id===observationRow.enquiryItemId),s=observation&&byId.get(observation.supplierId);
  if(!observation||!brief||!item||!s||exactReserved.has(brief.sourceKey)||
    !s.email||!s.website||!s.domain||/\bsample\b|test only|do not use/i.test(s.name+" "+(s.notes??"")))continue;
  const contactAddresses=[s.email,...s.contacts.flatMap(r=>r.email?[r.email]:[])].map(address);
  if(contactAddresses.some(a=>!a||excludedAddress(a,excluded)))continue;
  const stored={inventoryStatus:item.inventoryStatus,quantityFromStock:item.quantityFromStock,quantityToSource:item.quantityToSource,matchedProductId:item.matchedProductId,stockMatchStatus:item.stockMatchStatus,checkedAt:item.inventoryCheckedAt,stale:item.stockIsStale};
  const live=await resolveOptionInventory(c,{organizationId,buyerAddress,brief,briefs:briefs.values(),policy,now,stored});
  const packet=prepareSourceOptions(brief,{source,policy,observation,deniedRecipients:[...excluded],priorContacts:[],
    supplier:{...s,email:s.email,website:s.website,domain:s.domain,bounced:Boolean(s.bouncedAt),contacts:s.contacts.flatMap(r=>r.email?[{email:r.email}]:[])},
    stock:{...live,organizationId,enquiryItemId:item.id},
    mailbox:{organizationId,role:"PROCUREMENT",address:mailbox.address,connected:true,sendEnabled:true}});
  if(packet&&address(packet.to)&&!packets.has(packet.operationKey))packets.set(packet.operationKey,packet);
 }
 return [...packets.values()].sort((a,b)=>a.lineId.localeCompare(b.lineId)||a.to.localeCompare(b.to));
}
const RETIRED_RESERVATION="Retired before any attempt: current supplier evidence did not support the reserved contact; an eligible alternate covered the same source line.";
const neverClaimed={attempts:0,claimToken:null,claimedAt:null,leaseExpiresAt:null,nextAttemptAt:null,
 providerMessageId:null,providerThreadId:null,sentAt:null,reconciledAt:null} as const;
const neverClaimedFields={attempts:true,claimToken:true,claimedAt:true,leaseExpiresAt:true,nextAttemptAt:true,
 providerMessageId:true,providerThreadId:true,sentAt:true,reconciledAt:true} as const;
function cleanReservation(row:Record<keyof typeof neverClaimed,unknown>){
 return Object.entries(neverClaimed).every(([key,value])=>row[key as keyof typeof neverClaimed]===value);
}
type ReservationScope={organizationId:string;relatedType:"Enquiry";relatedId:string;kind:typeof OPTIONS_REHEARSAL_KIND};
type RetirementProof={recipient:string;supplierId:string;createdAt:Date;replacement:OptionPacket};
/** Require positive evidence that the selected supplier is obsolete. Absence
 * from a capped discovery shortlist, disabled policy or a transient load is
 * not evidence of revocation. Check the exact reserved seller + member here. */
async function reservedSupplierObsolete(tx:Client,scope:ReservationScope,proof:RetirementProof,now:Date){
 const {organizationId,relatedId}=scope,{recipient,supplierId,createdAt,replacement}=proof;
 const supplier=await tx.supplier.findFirst({where:{id:supplierId,organizationId},
  select:{email:true,website:true,domain:true,identityStatus:true,status:true,doNotContact:true,bouncedAt:true,isDemo:true}});
 if(!supplier)return false;
 if(supplier.doNotContact||supplier.bouncedAt||supplier.isDemo||supplier.status!=="ACTIVE"||
    supplier.identityStatus!=="VERIFIED"||(supplier.email!==null&&address(supplier.email)!==recipient))return true;
 const rows=await tx.sourcingCandidateEvidence.findMany({where:{organizationId,enquiryId:relatedId,enquiryItemId:replacement.lineId,
   supplierId,source:"OPTIONS_DISCOVERY",qualified:false},select:{id:true,organizationId:true,enquiryId:true,enquiryItemId:true,
   supplierId:true,source:true,qualified:true,evidenceJson:true},take:251});
 if(rows.length>250||createdAt>=now)return false;
 let formerlySupported=false;
 for(const row of rows){
  const o=readOptionsDiscoveryObservation(row);
  if(!o||o.policyVersion!==replacement.policyVersion||o.sourceBodyHash!==replacement.sourceBodyHash||
     hashPacket([organizationId,o.sourceMessageId,o.sourceKey])!==replacement.sourceLineKey||
     !optionSellerCapability(replacement.description,o.capabilityText)||
     !hasOfficialOutreachContact({supplierWebsite:supplier.website,supplierDomain:supplier.domain,email:recipient,
        capabilityUrl:o.sourceUrl,contact:o.contactProvenance}))continue;
  const observation={...o,contact:o.contactProvenance,email:recipient};
  if(exactOfficialObservation(observation,now))return false;
  if(exactOfficialObservation(observation,createdAt))formerlySupported=true;
 }
 return formerlySupported;
}
async function reserve(enquiryId:string,organizationId:string) {
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,enquiryId);
  const scope:ReservationScope={organizationId,kind:OPTIONS_REHEARSAL_KIND,relatedType:"Enquiry",relatedId:enquiryId};
  const [packets,old]=await Promise.all([currentPackets(tx,organizationId,enquiryId),
    tx.outboundMessage.findMany({where:scope,orderBy:[{createdAt:"asc"},{id:"asc"}],
      select:{id:true,createdAt:true,status:true,lastError:true,operationKey:true,recipient:true,metadataJson:true,...neverClaimedFields}})]);
  const holds=old.map(row=>{
   const parsed=parseJson<Meta|null>(row.metadataJson,null);
   return {...row,meta:parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed:{}};
  });
  const existing=new Set(holds.map(r=>r.operationKey));
  const retired=new Set(holds.filter(r=>r.status==="CANCELLED"&&r.lastError===RETIRED_RESERVATION&&cleanReservation(r)).map(r=>r.operationKey));
  const now=sourcingNow();
  for(const r of holds){
   const members=r.meta.members,supplierId=r.meta.supplierId;
   if(r.status!=="PENDING"||r.lastError!==null||!cleanReservation(r)||r.meta.mode!=="OPTIONS_ONLY"||!supplierId||
      !address(r.recipient)||!Array.isArray(members)||!members.length||members.length>50||
      members.some(m=>!m?.lineId||!m.sourceLineKey||!m.operationKey)||
      !packets.some(p=>p.supplierId!==supplierId&&p.to!==r.recipient&&members.some(m=>m.lineId===p.lineId&&m.sourceLineKey===p.sourceLineKey)))continue;
   const possible=planOptionReservations(packets,holds.filter(h=>h.id!==r.id&&!retired.has(h.operationKey)),new Set([...retired,r.operationKey]));
   const alternatives=possible.filter(g=>!existing.has(g.operationKey)&&g.supplierId!==supplierId&&g.to!==r.recipient)
      .flatMap(g=>g.members).filter(p=>members.some(m=>m.lineId===p.lineId&&m.sourceLineKey===p.sourceLineKey));
   for(const replacement of alternatives){
    if(!await reservedSupplierObsolete(tx,scope,{recipient:r.recipient,supplierId,createdAt:r.createdAt,replacement},now))continue;
    // The generic claim is also a conditional UPDATE. If it wins first,
    // retire nothing; never free a spent or possibly spent contact slot.
    const update=await tx.outboundMessage.updateMany({where:{...scope,id:r.id,operationKey:r.operationKey,recipient:r.recipient,
      metadataJson:r.metadataJson,status:"PENDING",lastError:null,...neverClaimed},
      data:{status:"CANCELLED",lastError:RETIRED_RESERVATION}});
    if(update.count===1)retired.add(r.operationKey);
    break;
   }
  }
  const groups=planOptionReservations(packets,holds.filter(r=>!retired.has(r.operationKey)),retired);
  for(const group of groups){
   if(existing.has(group.operationKey))continue;
   await tx.outboundMessage.create({data:{organizationId,operationKey:group.operationKey,kind:OPTIONS_REHEARSAL_KIND,channel:"EMAIL",recipient:group.to,
    subject:group.subject,body:group.text,relatedType:"Enquiry",relatedId:enquiryId,metadataJson:stringifyJson(groupMeta(group)),maxAttempts:1}});
  }
  return groups;
 },{timeout:20000});
}

/** One recorded supplier-only clarification/revision, never a commitment. */
async function negotiateOptions(g:ReturnType<typeof buildOptionsGroup>,organizationId:string){
 if(!g||!sourceOptionsRecordingEnabled())return;
 const id=g.operationKey,enquiryId=g.enquiryId,hash=hashPacket(g);
 const prepare=async(c:Client)=>{
  const now=sourcingNow(),[p,parent]=await Promise.all([c.sourcingPolicy.findFirst({where:{organizationId}}),c.outboundMessage.findFirst({where:{organizationId,operationKey:id,relatedType:"Enquiry",relatedId:enquiryId,kind:OPTIONS_REHEARSAL_KIND,status:"SENT",recipient:g.to},select:{id:true,providerMessageId:true,sentAt:true,metadataJson:true}})]);
  if(!p||!policyOn(p)||!negotiationPermission(p as unknown as SourcingPolicyRecord).allowed||!parent?.providerMessageId||!parent.sentAt||parent.sentAt>now||
     !Number.isFinite(p.maxWaitHours)||p.maxWaitHours<=0||now.valueOf()-parent.sentAt.valueOf()>Math.min(p.maxWaitHours,24)*3600000||parseJson<Meta>(parent.metadataJson,{}).hash!==hash)return null;
  const replies=await c.supplierEmailReply.findMany({where:{organizationId,supplierId:g.supplierId,inReplyTo:{in:[parent.providerMessageId,"<"+parent.providerMessageId+">"]},
    mailboxRole:"PROCUREMENT",mailboxAddress:g.from,fromAddress:g.to,receivedAt:{gte:parent.sentAt,lte:now}},orderBy:[{receivedAt:"desc"},{id:"desc"}],take:2,
    select:{id:true,subject:true,receivedAt:true,reviewStatus:true,matchingStatus:true,correlationJson:true,extractedJson:true,internetMessageId:true}});
  const last=replies[0];
  if(!last||replies[1]?.receivedAt.valueOf()===last.receivedAt.valueOf()||last.matchingStatus!=="MATCHED"||last.reviewStatus!=="DISMISSED")return null;
  const correlation=parseJson<{purpose?:string;outboundId?:string;commerciallyUsable?:boolean;providerReceivedAt?:string|null;sourceFormat?:string;receivedBodyDigest?:string}>(last.correlationJson,{});
  const proposal=parseJson<{purpose?:string;commerciallyUsable?:boolean;rows?:unknown}>(last.extractedJson,{});
  if(correlation?.sourceFormat!=="options-envelope-v1"||correlation.providerReceivedAt!==last.receivedAt.toISOString()||typeof correlation.receivedBodyDigest!=="string"||!/^[a-f0-9]{64}$/.test(correlation.receivedBodyDigest)||correlation.outboundId!==parent.id||correlation?.purpose!=="OPTION_PROPOSAL_ONLY"||correlation.commerciallyUsable!==false||
     proposal?.purpose!=="OPTION_PROPOSAL_ONLY"||proposal.commerciallyUsable!==false)return null;
  const text=optionFollowupText(proposal.rows,g.members),subject="Re: "+g.subject;
  return text?{text,subject,parent:parent.providerMessageId,replyId:last.id,inReplyTo:last.internetMessageId??parent.providerMessageId}:null;
 };
 const first=await prepare(db);
 if(!first)return;
 const operationKey="option-negotiation:"+id;
 const meta={...groupMeta(g),rootOperationKey:id,revisionRound:1,triggerReply:first.replyId};
 await sendOutboundOnce({operationKey,kind:OPTIONS_RECORDED_NEGOTIATION,channel:"EMAIL",recipient:g.to,subject:first.subject,body:first.text,relatedType:"Enquiry",relatedId:enquiryId,metadata:meta,maxAttempts:1},
 async({id:outId})=>db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,enquiryId);
  const [current,packets,ledger]=await Promise.all([prepare(tx),currentPackets(tx,organizationId,enquiryId),tx.outboundMessage.findFirst({where:{id:outId,organizationId,operationKey,kind:OPTIONS_RECORDED_NEGOTIATION,status:"SENDING",recipient:g.to,body:first.text,subject:first.subject},select:{metadataJson:true}})]);
  const lines=g.members.map(m=>packets.find(p=>m.operationKey===p.operationKey));
  if(!sourceOptionsRecordingEnabled()||!current||!ledger||parseJson<{triggerReply?:string}>(ledger.metadataJson,{}).triggerReply!==first.replyId||
    hashPacket(current)!==hashPacket(first)||!lines.every((x):x is OptionPacket=>!!x)||hashPacket(buildOptionsGroup(lines))!==hash)return {outcome:"FAILED_SAFE",error:"Options request changed before negotiation."};
  return recordWithNoProvider({to:g.to,from:g.from,subject:first.subject,text:first.text,kind:OPTIONS_RECORDED_NEGOTIATION,mailboxRole:"PROCUREMENT",inReplyTo:first.inReplyTo,references:first.parent});
 },{timeout:20000}));
}

/** Never opened in production or a real mailbox. Uses the normal durable
 * outbound claim against a loopback test database, then writes only to the
 * recorder, with no OAuth, provider URL or transport injection route. */
export async function runRecordedOptionsDispatch(enquiryId:string) {
 const count={captured:0,uncertain:0,held:0,duplicate:0};
 if(!sourceOptionsRecordingEnabled())return count;
 const organizationId=await requireTenantId();
 for(const frozen of await reserve(enquiryId,organizationId)){
  const hash=hashPacket(frozen),operationKey=frozen.operationKey;
  const result=await sendOutboundOnce({operationKey,kind:OPTIONS_REHEARSAL_KIND,channel:"EMAIL",recipient:frozen.to,
    subject:frozen.subject,body:frozen.text,relatedType:"Enquiry",relatedId:enquiryId,maxAttempts:1},
    async({id})=>db.$transaction(async tx=>{
      await lockCommercialEnquiry(tx,enquiryId);
      const [fresh,row]=await Promise.all([currentPackets(tx,organizationId,enquiryId),
       tx.outboundMessage.findFirst({where:{id,organizationId,operationKey,kind:OPTIONS_REHEARSAL_KIND,status:"SENDING",recipient:frozen.to,
          subject:frozen.subject,body:frozen.text,relatedType:"Enquiry",relatedId:enquiryId},select:{metadataJson:true}})]);
      const live=frozen.members.map(m=>fresh.find(p=>p.operationKey===m.operationKey));
      if(!sourceOptionsRecordingEnabled()||!row||parseJson<Meta>(row.metadataJson,{}).hash!==hash||
         (!live.every((p):p is OptionPacket=>!!p)||hashPacket(buildOptionsGroup(live))!==hash))return {outcome:"FAILED_SAFE",error:"Current options source, inventory, permit or recipient proof changed."};
      return recordWithNoProvider({to:frozen.to,from:frozen.from,subject:frozen.subject,text:frozen.text,html:frozen.html,kind:OPTIONS_REHEARSAL_KIND,
        mailboxRole:"PROCUREMENT"});
    },{timeout:20000}));
  if(result.status==="SENT"&&result.simulated)count.captured++;
  else if(result.status==="UNCERTAIN"||result.status==="IN_PROGRESS")count.uncertain++;
  else if(result.status==="ALREADY_SENT")count.duplicate++;
  else count.held++;
  if(result.status==="ALREADY_SENT"||result.status==="SENT")await negotiateOptions(frozen,organizationId);
 }
 return count;
}

type Reply={providerNativeReplyId?:string;providerReceivedAt?:Date;provider:string;externalMessageId:string;from:string;fromName?:string|null;subject?:string|null;
 inReplyTo?:string|null;references?:string|null;mailboxRole?:string|null;mailboxAddress?:string|null;
 internetMessageId?:string|null;providerThreadId?:string|null;body:string;bodyHtml?:string|null;receivedAt?:Date;attachmentFetchIncomplete?:boolean;attachments?:Array<{filename:string;buffer:Buffer}>};
/** Claims only our separately marked reply lane before any exact RFQ
 * correlator sees it. Invalid matches stay unlinked, never become offers. */
export async function ingestRecordedOptionReply(input:Reply,body:string):Promise<
 {handled:true;duplicate?:boolean;replyId?:string;status:"UNMATCHED"|"MATCHED";reason:string}|null> {
 if(!sourceOptionsRecordingEnabled())return null;
 const found=[...new Set([...(input.subject??"").matchAll(/\[ARGUS-OPTIONS:([a-f0-9]{32})\]/gi)].map(m=>m[1].toLowerCase()))];
 const statedOptions=/\[ARGUS-OPTIONS:/i.test(input.subject??"");
 const parent=input.inReplyTo?.trim().replace(/^<|>$/g,"")??"";
 if(!statedOptions&&!/^rec-[a-z0-9-]+$/i.test(parent))return null;
 const organizationId=await requireTenantId();
 const row=/^rec-[a-z0-9-]+$/i.test(parent)?await db.outboundMessage.findFirst({where:{organizationId,kind:{in:[OPTIONS_REHEARSAL_KIND,OPTIONS_RECORDED_NEGOTIATION]},
    status:"SENT",providerMessageId:parent},select:{id:true,recipient:true,metadataJson:true,subject:true,sentAt:true,relatedId:true,providerThreadId:true}}):null;
 if(!statedOptions&&!row)return null;
 const meta=parseJson<Meta>(row?.metadataJson,{});
 const from=address(input.from),to=address(input.mailboxAddress);
 const hold={handled:true as const,status:"UNMATCHED" as const,reason:"This options-only response was not bound to a current test delivery."};
 const hasFiles=Boolean(input.attachments?.length||input.attachmentFetchIncomplete);
 const officeAttachment=input.attachments?.some(f=>/\.(?:pdf|xlsx)$/i.test(f.filename));
 const native=input.providerReceivedAt;const received=native??input.receivedAt??new Date();const now=sourcingNow();
 if(!from||!to||!row||!row.sentAt||!meta.supplierId||!meta.correlation||(!meta.lineId&&!meta.members?.length)||meta.mode!=="OPTIONS_ONLY"||
    row.recipient!==from||meta.from!==to||input.mailboxRole!=="PROCUREMENT"||(hasFiles&&!native)||found.length!==1||
    (officeAttachment&&(!row.providerThreadId||row.providerThreadId!==input.providerThreadId||
      !/^[a-z0-9_+=./-]{1,512}$/i.test(input.providerNativeReplyId??"")))||
    found[0]!==meta.correlation||!Number.isFinite(received.valueOf())||!body.trim()||body.length>10000||!input.externalMessageId?.trim())return hold;
 if(received<row.sentAt)return {...hold,reason:"The reply time predates the recorded request."};
 if(received>now)return {...hold,reason:"The reply time time is later than the current processing time."};
 const [mailboxRow,blocked,supplier]=await Promise.all([
  db.mailboxConnection.findFirst({where:{organizationId,role:"PROCUREMENT"},select:{address:true,status:true,provider:true}}),
  db.excludedContact.findMany({where:{organizationId},select:{identifier:true}}),
  db.supplier.findFirst({where:{organizationId,id:meta.supplierId,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,isDemo:false},select:{email:true}}),
 ]);
 const denied=new Set(blocked.map(r=>r.identifier.trim().toLowerCase()));
 if(mailboxRow?.status!=="CONNECTED"||address(mailboxRow.address)!==to||mailboxRow.provider!==input.provider||
   address(supplier?.email)!==from||excludedAddress(from,denied)||excludedAddress(to,denied))return hold;
 const retainExactDiagnostics=async(replyId:string)=>{
  if(!row.relatedId||!sourceOptionsRecordingEnabled())return;
  const enquiryId=row.relatedId;
  await persistOptionRebindEvidence({organizationId,enquiryId,replyId,
    rawBodyDigest:hashPacket([input.body,input.bodyHtml??null]),currentPackets:tx=>currentPackets(tx,organizationId,enquiryId)});
 };
 const advance=async()=>{if(!meta.members?.length||!row.relatedId)return;const pp=await currentPackets(db,organizationId,row.relatedId);const members=meta.members.map(m=>pp.find(p=>p.operationKey===m.operationKey));if(!members.every((p):p is OptionPacket=>!!p))return;const g=buildOptionsGroup(members);if(g&&hashPacket(g)===meta.hash)await negotiateOptions(g,organizationId);};
 const old=await db.supplierEmailReply.findFirst({where:{organizationId,provider:input.provider,externalMessageId:input.externalMessageId},
  select:{id:true,matchingStatus:true,inReplyTo:true,correlationJson:true,fromAddress:true}});
 if(old){if(old.fromAddress!==from||old.inReplyTo!==input.inReplyTo||parseJson<{outboundId?:string}>(old.correlationJson,{}).outboundId!==row.id)return hold;if(old.matchingStatus==="MATCHED"){await retainExactDiagnostics(old.id);await advance();}return {handled:true,duplicate:true,replyId:old.id,status:old.matchingStatus==="MATCHED"?"MATCHED":"UNMATCHED",reason:"Options response previously retained."};}
 try{
  const doc=hasFiles?await readRecordedAttachmentOptions({organizationId,provider:input.provider,externalMessageId:input.externalMessageId,receivedAt:received,body:input.body,html:input.bodyHtml,members:meta.members??[],files:input.attachments??[],incomplete:input.attachmentFetchIncomplete===true}):null;
  const proposals=doc?.proposals??await readOptionReplyRows(input.body,input.bodyHtml,meta.members??[]);
  const matched=proposals.rows.length>0;
  const reply=await db.supplierEmailReply.create({data:{organizationId,supplierId:meta.supplierId,provider:input.provider,
   externalMessageId:input.externalMessageId,providerThreadId:input.providerThreadId??null,internetMessageId:input.internetMessageId??null,
   inReplyTo:input.inReplyTo??null,referencesHeader:input.references??null,fromAddress:from,fromName:input.fromName??null,subject:input.subject??null,
   bodySummary:body.trim().slice(0,4000),receivedAt:received,processedAt:new Date(),
   matchingStatus:matched?"MATCHED":"UNMATCHED",reviewStatus:"DISMISSED",extractionStatus:doc&&doc.state!=="COMPLETE"?"FAILED":matched?"EXTRACTED":"NO_TERMS",extractedJson:matched||doc?stringifyJson({...proposals,...(doc?{attachmentState:doc.state,attachmentNote:doc.note}:{})}):null,
   ...(doc?.files.length?{attachments:{create:doc.files.map(f=>({...f,organizationId}))}}:{}),mailboxRole:"PROCUREMENT",mailboxAddress:to,
   correlationJson:stringifyJson({purpose:"OPTION_PROPOSAL_ONLY",outboundId:row.id,providerReceivedAt:native?.toISOString()??null,providerNativeReplyId:input.providerNativeReplyId??null,sourceFormat:doc?"options-tabular-attachment-v1":"options-envelope-v1",...(doc?{attachmentState:doc.state,attachmentNote:doc.note}:{}),receivedBodyDigest:hashPacket([input.body,input.bodyHtml??null]),lineId:meta.lineId,lines:proposals.rows.map(r=>r.lineId),enquiryId:row.relatedId,commerciallyUsable:false})},
   select:{id:true}});
  if(matched){if(!doc)await retainExactDiagnostics(reply.id);await advance();}
  return {handled:true,replyId:reply.id,status:matched?"MATCHED":"UNMATCHED",reason:doc?.note??"Supplier options retained as reference only."};
 }catch(err){
  if(typeof err==="object"&&err&&"code" in err&&err.code==="P2002")return {handled:true,duplicate:true,status:"UNMATCHED",reason:"Options response previously retained."};
  throw err;
 }
}

