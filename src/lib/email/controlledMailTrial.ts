import {createHash,createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import {singleMailboxCheckAddress} from "./mailboxCheckContent";
import {pollSplitGmailInbox,type GmailSplitContinuation} from "./gmailSplitInbox";
const addr=z.string().email().max(254).regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+$/),id=z.string().regex(/^[A-Za-z0-9_+=-]{1,512}$/);
const shape=z.object({mode:z.enum(["stage","exclude"]),sharedTestCorrespondent:z.literal(true).optional(),exactIdTrial:z.literal(true).optional(),procurementProvider:z.literal("GMAIL").optional(),tenant:id,marker:z.string().regex(/^[a-f0-9]{32}$/),sales:addr,procurement:addr,buyer:addr,supplier:addr,gmailLabel:z.union([z.string().regex(/^Label_[A-Za-z0-9_-]+$/),z.literal("EXACT_RECEIPTS_ONLY")]),graphFolder:id,graphUser:id,since:z.string().datetime(),until:z.string().datetime()}).strict();
export type TrialRoute=z.infer<typeof shape>;
export const trialTag=(r:TrialRoute)=>"[ARGUS-TRIAL:"+r.marker+"]";
export const routeName=(r:TrialRoute)=>"Argus Trial "+r.marker;
export function trialRoute(tenant:string,raw=process.env.ARGUS_CONTROLLED_MAIL_ROUTE,dsn=process.env.DATABASE_URL):TrialRoute|null{
 const reserved=tenant.startsWith("argus-mailtrial-");
 if(!raw){if(reserved)throw Error("Dedicated trial route missing; ordinary intake is forbidden.");return null}
 const decoded=JSON.parse(raw);if(!reserved&&decoded?.mode==="exclude"&&typeof decoded.tenant==="string"&&decoded.tenant!==tenant)return null;const r=shape.parse(decoded);if(r.procurementProvider==="GMAIL"&&!(r.mode==="stage"&&reserved&&r.exactIdTrial&&r.sharedTestCorrespondent&&r.gmailLabel==="EXACT_RECEIPTS_ONLY"&&r.graphFolder==="EXACT_RECEIPTS_ONLY"&&r.graphUser==="EXACT_RECEIPTS_ONLY"))throw Error("Dual Gmail requires reserved exact stage without Graph settings");if(r.exactIdTrial?!(r.gmailLabel==="EXACT_RECEIPTS_ONLY"&&r.graphFolder==="EXACT_RECEIPTS_ONLY"&&r.sharedTestCorrespondent):r.gmailLabel==="EXACT_RECEIPTS_ONLY"||r.graphFolder==="EXACT_RECEIPTS_ONLY")throw Error("Inconsistent exact receipt mode");if(Date.parse(r.since)>=Date.parse(r.until)||Date.parse(r.until)-Date.parse(r.since)>86400000)throw Error("Bounded route window required");if((r.sharedTestCorrespondent?!(r.buyer===r.supplier&&new Set([r.sales,r.procurement,r.buyer]).size===3):new Set([r.sales,r.procurement,r.buyer,r.supplier]).size!==4)||!/^[A-Za-z0-9_=+-]{12,512}$/.test(r.graphFolder))throw Error("Distinct roles and opaque folder ID required");
 if(r.mode==="stage"){if(!reserved||r.tenant!==tenant||!dsn)throw Error("Dedicated trial tenant required");const u=new URL(dsn),now=Date.now();if(!["postgres:","postgresql:"].includes(u.protocol)||u.hostname!=="127.0.0.1"||!!u.search||!!u.hash||!/^\/argus_mailtrial_[a-z0-9_]+$/.test(u.pathname)||Date.parse(r.since)>now||Date.parse(r.until)<=now||Date.parse(r.until)>now+86400000)throw Error("Isolated local database and current 24-hour route required");}
 else if(reserved)throw Error("Dedicated trial cannot use a production exclusion");else if(r.tenant!==tenant)return null;
 return r;
}
export type Lane={id:string;role:string;provider:string;address:string};
export type GmailReplyPin={threadId:string;subject:string;inReplyTo:string};
export function validTrialReplyHeader(s:string|null|undefined):s is string{return typeof s==="string"&&s.length<=284&&/^<[A-Za-z0-9_+=%-]+(?:\.[A-Za-z0-9_+=%-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+>$/.test(s);}
export function usesTrialGmailProcurement(r:TrialRoute){return r.procurementProvider==="GMAIL"&&r.mode==="stage"&&!!r.exactIdTrial&&!!r.sharedTestCorrespondent&&r.tenant.startsWith("argus-mailtrial-")&&r.gmailLabel==="EXACT_RECEIPTS_ONLY"&&r.graphFolder==="EXACT_RECEIPTS_ONLY"&&r.graphUser==="EXACT_RECEIPTS_ONLY";}

export function trialRoles(r:TrialRoute,rows:Lane[]){return (!r.procurementProvider||usesTrialGmailProcurement(r))&&rows.length===2&&new Set(rows.map(x=>x.id)).size===2&&rows.some(x=>x.role==="SALES"&&x.provider==="GMAIL"&&x.address===r.sales)&&rows.some(x=>x.role==="PROCUREMENT"&&x.provider===(usesTrialGmailProcurement(r)?"GMAIL":"MICROSOFT365")&&x.address===r.procurement)}
export function marked(r:TrialRoute,subject:string|undefined){const m=subject?.match(/\[ARGUS-TRIAL:[^\]]*\]/gi);return m?.length===1&&m[0]===trialTag(r)}
export const laneTag=(role:string)=>role==="SALES"?"[ARGUS-ROLE:BUYER]":role==="PROCUREMENT"?"[ARGUS-ROLE:SUPPLIER]":"";
export function laneMarked(r:TrialRoute,role:string,subject:string|undefined){if(!marked(r,subject))return false;if(!r.sharedTestCorrespondent)return true;const tags=subject?.match(/\[ARGUS-ROLE:[^\]]*\]/gi);return tags?.length===1&&tags[0]===laneTag(role)&&!!laneTag(role);}
export function supplierTrialRef(s:string|undefined){const refs=s?.match(/\[ARGUS-RFQ:[^\]]*\]/gi);return refs?.length===1&&/^\[ARGUS-RFQ:[a-f0-9]{16,64}\]$/i.test(refs[0])?refs[0]:null;}
export function issuedTrialReply(r:TrialRoute,ref:string,rows:{enquiryId:string;subject:string|null;providerMessageId:string|null}[]){
 return rows.length>0&&rows.length<=20&&new Set(rows.map(x=>x.enquiryId)).size===1&&rows.every(x=>!!x.enquiryId&&!!x.providerMessageId&&!/^(?:rec-|simulated|fixture)/i.test(x.providerMessageId)&&laneMarked(r,"PROCUREMENT",x.subject??undefined)&&supplierTrialRef(x.subject??undefined)===ref);
}
export function stageSubject(r:TrialRoute,role:string,from:string|null|undefined,to:string,subject:string){
 if(r.mode!=="stage"||!laneTag(role)||from!==(role==="SALES"?r.sales:r.procurement)||to!==(role==="SALES"?r.buyer:r.supplier)||/[\r\n]/.test(subject))throw Error("Wrong trial role, sender or recipient");
 if(subject.length>700)throw Error("Trial subject too long");if(laneMarked(r,role,subject))return subject;if(/\[ARGUS-(?:TRIAL|ROLE):/i.test(subject))throw Error("Wrong trial marker");
 return [trialTag(r),...(r.sharedTestCorrespondent?[laneTag(role)]:[]),subject].join(" ");
}
export function excludeIncoming(r:TrialRoute,role:string,from:string|null,to:string|null,subject:string|undefined,internetId?:string){const wireRole=role==="SALES"?"buyer":role==="PROCUREMENT"?"supplier":null;const reserved=!!(r.exactIdTrial&&wireRole&&internetId&&new RegExp("^<argus[.]"+r.marker+"[.]"+wireRole+"[.][a-f0-9]{32}@[A-Za-z0-9.-]+>$").test(internetId));return r.mode==="exclude"&&(marked(r,subject)||reserved)&&((role==="SALES"&&from===r.buyer&&to===r.sales)||(role==="PROCUREMENT"&&from===r.supplier&&to===r.procurement));}
/** Forwarding has no native role or To field. Its authenticated tenant plus the exact
 * reserved subject marker can quarantine synthetic forwards, never authorize intake. */
export function ignoreTrialForward(r:TrialRoute,from:string,subject:string|undefined,mid:string){
 if(r.mode==="stage")return true;
 return marked(r,subject)||excludeIncoming(r,"SALES",singleMailboxCheckAddress(from),r.sales,undefined,mid)||excludeIncoming(r,"PROCUREMENT",singleMailboxCheckAddress(from),r.procurement,undefined,mid);
}
export function excludeTrialSent(r:TrialRoute,from:string|undefined,to:string|undefined,when:number,subject:string|undefined){return r.mode==="exclude"&&marked(r,subject)&&from?.toLowerCase()===r.procurement&&to?.toLowerCase()===r.supplier&&when>=Date.parse(r.since)&&when<=Date.parse(r.until);}
type Headers={name?:string;value?:string}[];
export function gmailAllowed(r:TrialRoute,m:{id?:string;threadId?:string;internalDate?:string;labelIds?:string[];payload?:{headers?:Headers}},id:string,expectedMid?:string,role:string="SALES",expected?:GmailReplyPin){
 const hs=m.payload?.headers??[],v=(s:string)=>hs.filter(h=>h.name?.toLowerCase()===s).map(h=>h.value??""),one=(s:string)=>v(s).length===1?v(s)[0]:null;
 if(role!=="SALES"&&role!=="PROCUREMENT")return false;
 const supplier=role==="PROCUREMENT",from=supplier?r.supplier:r.buyer,to=supplier?r.procurement:r.sales,subject=one("subject")??undefined;
 const inReplyTo=one("in-reply-to");
 if(supplier&&(!usesTrialGmailProcurement(r)||!m.threadId||!/^[A-Za-z0-9_+=-]{1,512}$/.test(m.threadId)||!supplierTrialRef(subject)||/^(?:\s*re\s*:\s*)*\s*fwd?\s*:/i.test(subject??"")||!validTrialReplyHeader(inReplyTo)||(expected&&(m.threadId!==expected.threadId||subject!==expected.subject||inReplyTo!==expected.inReplyTo))))return false;
 if(!supplier&&expected)return false;
 return m.id===id&&inWindow(r,Number(m.internalDate))&&(r.exactIdTrial?(!!expectedMid&&one("message-id")===expectedMid&&m.labelIds?.includes("INBOX")):(m.labelIds?.includes(r.gmailLabel)&&!m.labelIds.includes("INBOX")))&&!m.labelIds?.some(l=>["SENT","SPAM","TRASH","DRAFT"].includes(l))&&singleMailboxCheckAddress(one("from"))===from&&singleMailboxCheckAddress(one("to"))===to&&laneMarked(r,role,subject)&&(supplier||!r.sharedTestCorrespondent||!(/\[ARGUS-RFQ:/i.test(subject??"")))&&(!v("sender").length||singleMailboxCheckAddress(one("sender"))===from)&&(!v("reply-to").length||singleMailboxCheckAddress(one("reply-to"))===from)&&!v("cc").length&&!v("bcc").length;
}
export type GraphEnvelope={id?:string;internetMessageId?:string;parentFolderId?:string;conversationId?:string;subject?:string;receivedDateTime?:string;from?:{emailAddress?:{address?:string}};sender?:{emailAddress?:{address?:string}};toRecipients?:{emailAddress?:{address?:string}}[];ccRecipients?:unknown[];bccRecipients?:unknown[];"@removed"?:unknown};
export function graphAllowed(r:TrialRoute,m:GraphEnvelope,id:string,expected?:{folder:string;mid:string}){return !r.procurementProvider&&m.id===id&&(r.exactIdTrial?!!expected&&m.parentFolderId===expected.folder&&m.internetMessageId===expected.mid:m.parentFolderId===r.graphFolder)&&laneMarked(r,"PROCUREMENT",m.subject)&&(!r.sharedTestCorrespondent||!!supplierTrialRef(m.subject))&&m.from?.emailAddress?.address?.toLowerCase()===r.supplier&&m.sender?.emailAddress?.address?.toLowerCase()===r.supplier&&m.toRecipients?.length===1&&m.toRecipients[0]?.emailAddress?.address?.toLowerCase()===r.procurement&&m.ccRecipients?.length===0&&m.bccRecipients?.length===0;}
const g="https://gmail.googleapis.com/gmail/v1/users/me/",ms="https://graph.microsoft.com/v1.0/me",meta="id,conversationId,parentFolderId,subject,from,sender,toRecipients,ccRecipients,bccRecipients,receivedDateTime";
export const trialCursorKey=(r:TrialRoute,l:Lane)=>createHash("sha256").update(JSON.stringify([r.tenant,!!r.sharedTestCorrespondent,!!r.exactIdTrial,r.marker,r.sales,r.procurement,r.buyer,r.supplier,r.gmailLabel,r.graphFolder,r.graphUser,r.since,r.until,l.id,l.role,l.provider,l.address,...(r.procurementProvider?["procurementProvider",r.procurementProvider]:[])])).digest("hex");
export type TrialCursor={scope:string;seal?:string;seen?:string[];historyId?:string;page?:GmailSplitContinuation|null;delta?:string};
function seal(cursor:TrialCursor){const secret=process.env.AUTH_SECRET;if(!secret||secret.length<24)throw Error("A staging-only cursor secret is required");const {seal:_ignored,...bound}=cursor;return createHmac("sha256",secret).update(JSON.stringify(bound)).digest("hex")}
function stamped(c:TrialCursor):TrialCursor{return {...c,seal:seal(c)}}
function inWindow(r:TrialRoute,ms:number){return Number.isFinite(ms)&&ms>=Date.parse(r.since)&&ms<=Math.min(Date.now()+30000,Date.parse(r.until))}
function deltaPath(r:TrialRoute){return ms+"/mailFolders/"+encodeURIComponent(r.graphFolder)+"/messages/delta"}
function cursorUrl(r:TrialRoute,s:string){try{const u=new URL(s),base=new URL(deltaPath(r));const keys=[...u.searchParams.keys()].map(k=>k.toLowerCase());return !u.hash&&!u.username&&!u.password&&u.origin===base.origin&&decodeURIComponent(u.pathname)===decodeURIComponent(base.pathname)&&!/%2f|%5c/i.test(u.pathname)&&new Set(keys).size===keys.length&&keys.length>0&&keys.every(k=>["$skiptoken","$deltatoken","$select"].includes(k))&&keys.some(k=>k==="$skiptoken"||k==="$deltatoken")&&[...u.searchParams].every(([k,v])=>k.toLowerCase()!=="$select"||v===meta)&&u.toString().length<=12000}catch{return false}}
export async function pollTrial(r:TrialRoute,l:Lane,token:string,cursor:TrialCursor|undefined,gmail:(id:string,expectedMid?:string,expected?:GmailReplyPin)=>Promise<{ok:true;ingested:boolean}|{ok:false;error:string}>,graph:(m:any)=>Promise<{ingested:boolean}>,fullSelect:string,issued?:(ref:string,conversation:string)=>Promise<boolean>){
 if(r.mode!=="stage"||Date.parse(r.until)<=Date.now()||(r.procurementProvider&&!usesTrialGmailProcurement(r)))throw Error("No active staging route");
 const scope=trialCursorKey(r,l);if(cursor&&(cursor.scope!==scope||!cursor.seal||!/^[a-f0-9]{64}$/.test(cursor.seal)||!timingSafeEqual(Buffer.from(cursor.seal,"hex"),Buffer.from(seal(cursor),"hex"))))throw Error("Wrong or altered trial cursor scope");seal({scope});
 async function get(url:string|URL){if(Date.parse(r.until)<=Date.now())throw Error("Trial expired");const res=await fetch(url,{headers:{Authorization:"Bearer "+token},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(8000)});if(!res.ok)throw Error("Trial metadata/read failed (HTTP "+res.status+")");return res.json();}
 if(r.exactIdTrial){const {pollExactTrial}=await import("./exactTrialReceipts");const q=await pollExactTrial(r,l,cursor,get,gmail,graph,fullSelect,issued);return {...q,cursor:stamped({scope,seen:q.seen})};}
 if(cursor?.seen)throw Error("Exact receipt cursor cannot poll a folder");
 if(l.role==="SALES"&&l.provider==="GMAIL"&&l.address===r.sales){if(cursor?.delta)throw Error("Wrong cursor type");
  const label=await get(g+"labels/"+r.gmailLabel);if(label.id!==r.gmailLabel||label.type!=="user"||label.name!==routeName(r))throw Error("Unverified Gmail trial label");
  const q=await pollSplitGmailInbox({token,account:r.sales,configAccount:r.sales,subject:scope,historyId:cursor?.historyId,continuation:cursor?.page,query:"",label:r.gmailLabel,maxMessages:20,ingest:async id=>{
   const u=new URL(g+"messages/"+encodeURIComponent(id));u.searchParams.set("format","metadata");for(const h of ["From","Sender","Reply-To","To","Cc","Bcc","Subject"])u.searchParams.append("metadataHeaders",h);
   const metadata=await get(u);if(!inWindow(r,Number(metadata.internalDate))||!gmailAllowed(r,metadata,id))return {ok:true,ingested:false};return gmail(id);
  }});if(!q.ok)throw Error("Scoped Gmail poll incomplete; no ordinary inbox fallback");
  return {processed:q.processed,skipped:q.skipped,cursor:stamped({scope,historyId:q.nextConfig.historyId,page:q.nextConfig.gmailSplitContinuation})};
 }
 if(l.role!=="PROCUREMENT"||l.provider!=="MICROSOFT365"||l.address!==r.procurement||cursor?.page||cursor?.historyId)throw Error("Unscoped mailbox");
 if(cursor?.delta&&!cursorUrl(r,cursor.delta))throw Error("Wrong Graph folder/cursor");
 const profile=await get(ms+"?$select=id,mail,userPrincipalName");if(profile.id!==r.graphUser||(profile.mail||profile.userPrincipalName)?.toLowerCase()!==r.procurement)throw Error("Unverified Outlook principal");
 for(const role of ["inbox","sentitems"]){const system=await get(ms+"/mailFolders/"+role+"?$select=id");if(!system.id||system.id===r.graphFolder)throw Error("Default Outlook folder cannot be the trial folder");}
 const base=ms+"/mailFolders/"+encodeURIComponent(r.graphFolder);
 const f=await get(base+"?$select=id,displayName");if(f.id!==r.graphFolder||f.displayName!==routeName(r))throw Error("Unverified trial folder");
 let processed=0,skipped=0;const data=await get(cursor?.delta??(deltaPath(r)+"?$select="+meta+"&$top=20"));const next=data["@odata.nextLink"],delta=data["@odata.deltaLink"];
 if(!Array.isArray(data.value)||data.value.length>100||!!next===!!delta||!cursorUrl(r,next||delta))throw Error("Unbound Graph folder continuation");
 for(const m of data.value as GraphEnvelope[]){if(m["@removed"]||!inWindow(r,Date.parse(m.receivedDateTime??""))||!m.id||!id.safeParse(m.id).success||!graphAllowed(r,m,m.id)){skipped++;continue}
 if(r.sharedTestCorrespondent&&(!m.conversationId||!issued||!await issued(supplierTrialRef(m.subject)!,m.conversationId))){skipped++;continue}
 const full=await get(base+"/messages/"+encodeURIComponent(m.id)+"?$select="+[...new Set([...meta.split(","),...fullSelect.split(",")])].join(","));if(!inWindow(r,Date.parse(full.receivedDateTime??""))||!graphAllowed(r,full,m.id)||full.conversationId!==m.conversationId||full.subject!==m.subject){skipped++;continue}
 if((await graph(full)).ingested)processed++;else skipped++;}
 return {processed,skipped,cursor:stamped({scope,delta:next||delta})};
}