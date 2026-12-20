import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { sendOutboundOnce } from "../outbound/messages";
import { sourceBackedOptions } from "../workflow/sourceBackedOptions";
import { sourcingNow } from "./clock";
import { prepareSourceOptions, readOptionsDiscoveryObservation, type OptionPacket } from "./sourceOptionsHandoff";
import { normalizeOutreachEmail } from "./outreachShortlist";
import { recordWithNoProvider } from "./transport";
import type { SourcingPolicyRecord } from "./policy";

export const OPTIONS_REHEARSAL_KIND="SUPPLIER_OPTIONS_REHEARSAL";
type Client=Prisma.TransactionClient;
const packetDigest=(p:OptionPacket)=>createHash("sha256").update(JSON.stringify(p)).digest("hex");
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
 const packets=new Map<string,OptionPacket>();
 for(const observationRow of observations){
  const observation=readOptionsDiscoveryObservation(observationRow),brief=briefs.get(observationRow.enquiryItemId);
  const item=enquiry.items.find(i=>i.id===observationRow.enquiryItemId),s=observation&&byId.get(observation.supplierId);
  if(!observation||!brief||!item||!s||exactReserved.has(brief.sourceKey)||item.quantityToSource==null||
    !s.email||!s.website||!s.domain||/\bsample\b|test only|do not use/i.test(s.name+" "+(s.notes??"")))continue;
  const contactAddresses=[s.email,...s.contacts.flatMap(r=>r.email?[r.email]:[])].map(address);
  if(contactAddresses.some(a=>!a||excludedAddress(a,excluded)))continue;
  const packet=prepareSourceOptions(brief,{source,policy,observation,deniedRecipients:[...excluded],priorContacts:[],
    supplier:{...s,email:s.email,website:s.website,domain:s.domain,bounced:Boolean(s.bouncedAt),contacts:s.contacts.flatMap(r=>r.email?[{email:r.email}]:[])},
    stock:{organizationId,enquiryItemId:item.id,inventoryStatus:item.inventoryStatus,quantityFromStock:item.quantityFromStock,
      quantityToSource:item.quantityToSource,matchedProductId:item.matchedProductId,stockMatchStatus:item.stockMatchStatus,
      checkedAt:item.inventoryCheckedAt,stale:item.stockIsStale},
    mailbox:{organizationId,role:"PROCUREMENT",address:mailbox.address,connected:true,sendEnabled:true}});
  if(packet&&address(packet.to)&&!packets.has(packet.operationKey))packets.set(packet.operationKey,packet);
 }
 return [...packets.values()].sort((a,b)=>a.lineId.localeCompare(b.lineId)||a.to.localeCompare(b.to));
}
type Meta={mode?:string;sourceLineKey?:string;hash?:string;supplierId?:string;from?:string;correlation?:string;lineId?:string};
const key=(packet:OptionPacket)=>"options-rehearsal:"+packet.operationKey;
async function reserve(enquiryId:string,organizationId:string) {
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,enquiryId);
  const [packets,old]=await Promise.all([currentPackets(tx,organizationId,enquiryId),
    tx.outboundMessage.findMany({where:{organizationId,kind:OPTIONS_REHEARSAL_KIND,relatedType:"Enquiry",relatedId:enquiryId},
      select:{operationKey:true,recipient:true,metadataJson:true}})]);
  const holds=old.map(row=>({...row,meta:parseJson<Meta>(row.metadataJson,{})}));
  const reserved:OptionPacket[]=[];
  for(const packet of packets){
   const operationKey=key(packet),hash=packetDigest(packet);
   const previous=holds.find(r=>r.operationKey===operationKey);
   if(previous){
    if(previous.meta.hash===hash&&previous.recipient===packet.to)reserved.push(packet);
    continue;
   }
   const sameLine=holds.filter(r=>r.meta.sourceLineKey===packet.sourceLineKey);
   if(sameLine.length>=packet.contactLimit||sameLine.some(r=>r.meta.supplierId===packet.supplierId||r.recipient===packet.to))continue;
   const meta={mode:"OPTIONS_ONLY",hash,sourceLineKey:packet.sourceLineKey,supplierId:packet.supplierId,
    from:packet.from,correlation:packet.correlation,lineId:packet.lineId};
   const metadataJson=stringifyJson(meta);
   await tx.outboundMessage.create({data:{organizationId,operationKey,kind:OPTIONS_REHEARSAL_KIND,channel:"EMAIL",recipient:packet.to,
     subject:packet.subject,body:packet.text,relatedType:"Enquiry",relatedId:enquiryId,metadataJson,maxAttempts:1}});
   holds.push({operationKey,recipient:packet.to,meta,metadataJson});reserved.push(packet);
  }
  return reserved;
 },{timeout:20000});
}
/** Never opened in production or a real mailbox. Uses the normal durable
 * outbound claim against a loopback test database, then writes only to the
 * recorder, with no OAuth, provider URL or transport injection route. */
export async function runRecordedOptionsDispatch(enquiryId:string) {
 const count={captured:0,uncertain:0,held:0,duplicate:0};
 if(!sourceOptionsRecordingEnabled())return count;
 const organizationId=await requireTenantId();
 for(const frozen of await reserve(enquiryId,organizationId)){
  const hash=packetDigest(frozen),operationKey=key(frozen);
  const result=await sendOutboundOnce({operationKey,kind:OPTIONS_REHEARSAL_KIND,channel:"EMAIL",recipient:frozen.to,
    subject:frozen.subject,body:frozen.text,relatedType:"Enquiry",relatedId:enquiryId,maxAttempts:1},
    async({id})=>db.$transaction(async tx=>{
      await lockCommercialEnquiry(tx,enquiryId);
      const [fresh,row]=await Promise.all([currentPackets(tx,organizationId,enquiryId),
       tx.outboundMessage.findFirst({where:{id,organizationId,operationKey,kind:OPTIONS_REHEARSAL_KIND,status:"SENDING",recipient:frozen.to,
          subject:frozen.subject,body:frozen.text,relatedType:"Enquiry",relatedId:enquiryId},select:{metadataJson:true}})]);
      if(!sourceOptionsRecordingEnabled()||!row||parseJson<Meta>(row.metadataJson,{}).hash!==hash||
         !fresh.some(p=>p.operationKey===frozen.operationKey&&packetDigest(p)===hash))return {outcome:"FAILED_SAFE",error:"Current options source, inventory, permit or recipient proof changed."};
      return recordWithNoProvider({to:frozen.to,from:frozen.from,subject:frozen.subject,text:frozen.text,html:frozen.html,kind:OPTIONS_REHEARSAL_KIND,
        mailboxRole:"PROCUREMENT"});
    },{timeout:20000}));
  if(result.status==="SENT"&&result.simulated)count.captured++;
  else if(result.status==="UNCERTAIN"||result.status==="IN_PROGRESS")count.uncertain++;
  else if(result.status==="ALREADY_SENT")count.duplicate++;
  else count.held++;
 }
 return count;
}

type Reply={provider:string;externalMessageId:string;from:string;fromName?:string|null;subject?:string|null;
 inReplyTo?:string|null;references?:string|null;mailboxRole?:string|null;mailboxAddress?:string|null;
 internetMessageId?:string|null;providerThreadId?:string|null;body:string;receivedAt?:Date;attachments?:unknown[]};
/** Claims only our separately marked reply lane before any exact RFQ
 * correlator sees it. Invalid matches stay unlinked, never become offers. */
export async function ingestRecordedOptionReply(input:Reply,body:string):Promise<
 {handled:true;duplicate?:boolean;replyId?:string;status:"UNMATCHED";reason:string}|null> {
 if(!sourceOptionsRecordingEnabled())return null;
 const found=[...new Set([...(input.subject??"").matchAll(/\[ARGUS-OPTIONS:([a-f0-9]{32})\]/gi)].map(m=>m[1].toLowerCase()))];
 const statedOptions=/\[ARGUS-OPTIONS:/i.test(input.subject??"");
 const parent=input.inReplyTo?.trim().replace(/^<|>$/g,"")??"";
 if(!statedOptions&&!/^rec-[a-z0-9-]+$/i.test(parent))return null;
 const organizationId=await requireTenantId();
 const row=/^rec-[a-z0-9-]+$/i.test(parent)?await db.outboundMessage.findFirst({where:{organizationId,kind:OPTIONS_REHEARSAL_KIND,
    status:"SENT",providerMessageId:parent},select:{id:true,recipient:true,metadataJson:true,subject:true,sentAt:true,relatedId:true}}):null;
 if(!statedOptions&&!row)return null;
 const meta=parseJson<Meta>(row?.metadataJson,{});
 const from=address(input.from),to=address(input.mailboxAddress);
 const hold={handled:true as const,status:"UNMATCHED" as const,reason:"This options-only response was not bound to a current test delivery."};
 if(!from||!to||!row||!row.sentAt||!meta.supplierId||!meta.correlation||!meta.lineId||meta.mode!=="OPTIONS_ONLY"||
    row.recipient!==from||meta.from!==to||input.mailboxRole!=="PROCUREMENT"||input.attachments?.length||found.length!==1||
    found[0]!==meta.correlation||!body.trim()||body.length>10000||!input.externalMessageId?.trim())return hold;
 const [mailboxRow,blocked,supplier]=await Promise.all([
  db.mailboxConnection.findFirst({where:{organizationId,role:"PROCUREMENT"},select:{address:true,status:true,provider:true}}),
  db.excludedContact.findMany({where:{organizationId},select:{identifier:true}}),
  db.supplier.findFirst({where:{organizationId,id:meta.supplierId,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,isDemo:false},select:{email:true}}),
 ]);
 const denied=new Set(blocked.map(r=>r.identifier.trim().toLowerCase()));
 if(mailboxRow?.status!=="CONNECTED"||address(mailboxRow.address)!==to||mailboxRow.provider!==input.provider||
   address(supplier?.email)!==from||excludedAddress(from,denied)||excludedAddress(to,denied))return hold;
 const old=await db.supplierEmailReply.findFirst({where:{organizationId,provider:input.provider,externalMessageId:input.externalMessageId},
  select:{id:true}});
 if(old)return {handled:true,duplicate:true,replyId:old.id,status:"UNMATCHED",reason:"Options response previously retained."};
 try{
  const reply=await db.supplierEmailReply.create({data:{organizationId,supplierId:meta.supplierId,provider:input.provider,
   externalMessageId:input.externalMessageId,providerThreadId:input.providerThreadId??null,internetMessageId:input.internetMessageId??null,
   inReplyTo:input.inReplyTo??null,referencesHeader:input.references??null,fromAddress:from,fromName:input.fromName??null,subject:input.subject??null,
   bodySummary:body.trim().slice(0,4000),receivedAt:input.receivedAt??new Date(),processedAt:new Date(),
   matchingStatus:"UNMATCHED",reviewStatus:"DISMISSED",extractionStatus:"NO_TERMS",mailboxRole:"PROCUREMENT",mailboxAddress:to,
   correlationJson:stringifyJson({purpose:"OPTION_PROPOSAL_ONLY",outboundId:row.id,lineId:meta.lineId,enquiryId:row.relatedId,commerciallyUsable:false})},
   select:{id:true}});
  return {handled:true,replyId:reply.id,status:"UNMATCHED",reason:"Supplier options retained as reference only."};
 }catch(err){
  if(typeof err==="object"&&err&&"code" in err&&err.code==="P2002")return {handled:true,duplicate:true,status:"UNMATCHED",reason:"Options response previously retained."};
  throw err;
 }
}

