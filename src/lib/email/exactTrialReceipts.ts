import {createHash} from "node:crypto";
import {z} from "zod";
import {gmailAllowed,graphAllowed,supplierTrialRef,usesTrialGmailProcurement,validTrialReplyHeader,type GmailReplyPin,type TrialRoute,type Lane,type TrialCursor,type GraphEnvelope} from "./controlledMailTrial";

const receipt=z.object({lane:z.enum(["SALES","PROCUREMENT"]),connection:z.string().regex(/^[a-zA-Z0-9_=-]{1,128}$/),mid:z.string().regex(/^<[A-Za-z0-9._+=%-]{1,180}@[A-Za-z0-9.-]{1,100}>$/)}).strict();
const permit=z.object({tenant:z.string(),marker:z.string(),receipts:z.array(receipt).min(1).max(12)}).strict();
const gmailRoot="https://gmail.googleapis.com/gmail/v1/users/me/",graphRoot="https://graph.microsoft.com/v1.0/me";
const graphMeta="id,internetMessageId,conversationId,parentFolderId,subject,from,sender,toRecipients,ccRecipients,bccRecipients,receivedDateTime";
const providerId=(s:unknown):s is string=>typeof s==="string"&&/^[A-Za-z0-9_+=-]{1,512}$/.test(s);
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
type Load=(url:string|URL)=>Promise<any>;
type Gmail=(id:string,mid?:string,expected?:GmailReplyPin)=>Promise<{ok:true;ingested:boolean}|{ok:false;error:string}>;

export function trialLaneReceipts(r:TrialRoute,l:Lane,cursor?:TrialCursor){
 if(!r.exactIdTrial||r.mode!=="stage"||!r.sharedTestCorrespondent||(r.procurementProvider&&!usesTrialGmailProcurement(r))||cursor?.historyId||cursor?.delta||cursor?.page)throw Error("Not an isolated receipt-only lane");
 const sales=l.role==="SALES"&&l.provider==="GMAIL"&&l.address===r.sales;
 if(!sales&&!(l.role==="PROCUREMENT"&&l.provider===(usesTrialGmailProcurement(r)?"GMAIL":"MICROSOFT365")&&l.address===r.procurement))throw Error("Unknown receipt lane");
 let decoded:unknown;try{decoded=JSON.parse(process.env.ARGUS_CONTROLLED_MAIL_RECEIPTS??"null")}catch{throw Error("Bad receipt manifest");}
 const check=permit.safeParse(decoded);if(!check.success)throw Error("An exact bounded receipt manifest is required");const p=check.data;
 if(p.tenant!==r.tenant||p.marker!==r.marker||new Set(p.receipts.map(x=>x.mid)).size!==p.receipts.length)throw Error("Incorrect or duplicate receipt scope");
 const rows=p.receipts.filter(x=>x.lane===l.role);
 if(rows.some(x=>x.connection!==l.id))throw Error("Receipt belongs to another connection");
 return rows;
}
export async function pollExactTrial(r:TrialRoute,l:Lane,cursor:TrialCursor|undefined,get:Load,gmail:Gmail,graph:(m:any)=>Promise<{ingested:boolean}>,fullSelect:string,issued?: (ref:string,conversation:string)=>Promise<boolean>){
 const rows=trialLaneReceipts(r,l,cursor),sales=l.role==="SALES",gmailLane=l.provider==="GMAIL";
 const allowed=new Set(rows.map(x=>digest(x.mid))),seen=new Set(cursor?.seen??[]);if([...seen].some(x=>!allowed.has(x)))throw Error("Receipt grants cannot be removed from an active cursor");
 const pending=rows.filter(x=>!seen.has(digest(x.mid)));let processed=0,skipped=0;
 if(!pending.length)return {processed,skipped,seen:[...seen]};
 let folder="";if(gmailLane){const p=await get(gmailRoot+"profile?fields=emailAddress");if(p.emailAddress?.toLowerCase()!==(sales?r.sales:r.procurement))throw Error("Different Gmail principal");}
 else{const p=await get(graphRoot+"?$select=id,mail,userPrincipalName");if(p.id!==r.graphUser||(p.mail||p.userPrincipalName)?.toLowerCase()!==r.procurement)throw Error("Different Graph principal");folder=(await get(graphRoot+"/mailFolders/inbox?$select=id")).id;if(!providerId(folder))throw Error("Unverified native inbox");}
 const within=(when:string|undefined)=>{const at=Date.parse(when??"");return Number.isFinite(at)&&at>=Date.parse(r.since)&&at<=Math.min(Date.parse(r.until),Date.now()+30000)};
 for(const {mid} of pending){
  if(gmailLane){const u=new URL(gmailRoot+"messages");u.searchParams.set("q","rfc822msgid:"+mid);u.searchParams.set("labelIds","INBOX");u.searchParams.set("maxResults","2");u.searchParams.set("fields","nextPageToken,messages(id)");
   const list=await get(u),hits=list.messages??[];if(!Array.isArray(hits)||hits.length>1||list.nextPageToken)throw Error("Ambiguous exact Gmail receipt");if(!hits.length){skipped++;continue}const id=hits[0]?.id;if(!providerId(id))throw Error("Invalid exact Gmail ID");
   const v=new URL(gmailRoot+"messages/"+encodeURIComponent(id));v.searchParams.set("format","metadata");for(const header of ["From","Sender","Reply-To","To","Cc","Bcc","Subject","Message-ID",...(sales?[]:["In-Reply-To"])])v.searchParams.append("metadataHeaders",header);
   const metadata=await get(v);if(!gmailAllowed(r,metadata,id,mid,l.role)){skipped++;continue}
   let expected:GmailReplyPin|undefined;
   if(!sales){const subjects=metadata.payload?.headers?.filter((h:{name?:string})=>h.name?.toLowerCase()==="subject")??[],subject=subjects.length===1?subjects[0].value:undefined,ref=supplierTrialRef(subject);
    if(!ref||!providerId(metadata.threadId)||!issued||!await issued(ref,metadata.threadId)){skipped++;continue}
    const replies=metadata.payload?.headers?.filter((h:{name?:string})=>h.name?.toLowerCase()==="in-reply-to")??[],inReplyTo=replies.length===1?replies[0].value:undefined;if(!validTrialReplyHeader(inReplyTo)){skipped++;continue}
    expected={threadId:metadata.threadId,subject,inReplyTo};
   }
   const result=sales?await gmail(id,mid):await gmail(id,mid,expected);if(!result.ok)throw Error("Native Gmail receipt ingestion failed");if(result.ingested)processed++;else skipped++;
  }else{const base=graphRoot+"/mailFolders/"+encodeURIComponent(folder)+"/messages";const u=new URL(base);u.searchParams.set("$filter","internetMessageId eq '"+mid+"'");u.searchParams.set("$select",graphMeta);u.searchParams.set("$top","2");
   const list=await get(u),hits=list.value;if(!Array.isArray(hits)||hits.length>1||list["@odata.nextLink"])throw Error("Ambiguous exact Graph receipt");if(!hits.length){skipped++;continue}const m:GraphEnvelope=hits[0],id=m?.id,scope={folder,mid},ref=supplierTrialRef(m?.subject);
   if(!providerId(id)||!within(m.receivedDateTime)||!graphAllowed(r,m,id,scope)||!ref||!m.conversationId||!issued||!await issued(ref,m.conversationId)){skipped++;continue}
   const v=new URL(base+"/"+encodeURIComponent(id));v.searchParams.set("$select",[...new Set([...graphMeta.split(","),...fullSelect.split(",")])].join(","));
   const full=await get(v);if(!within(full.receivedDateTime)||!graphAllowed(r,full,id,scope)||full.subject!==m.subject||full.conversationId!==m.conversationId){skipped++;continue}
   if((await graph(full)).ingested)processed++;else skipped++;
  }
  seen.add(digest(mid));
 }
 return {processed,skipped,seen:[...seen]};
}