import {createHash} from "node:crypto";
const addr=(s:unknown)=>typeof s==="string"?s.trim().toLowerCase():"";
export function outboundInternetId(operation:string,from:string,to:string,subject:string,text:string){
 const domain=addr(from).split("@")[1];if(!domain||!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)||!operation||operation.length>512)return null;
 return "<argus-"+createHash("sha256").update(JSON.stringify([operation,addr(from),addr(to),subject,text])).digest("hex")+"@"+domain+">";
}
type Row={id?:string;conversationId?:string;internetMessageId?:string;isDraft?:boolean;subject?:string;sentDateTime?:string;from?:{emailAddress?:{address?:string}};toRecipients?:{emailAddress?:{address?:string}}[];ccRecipients?:unknown[];bccRecipients?:unknown[];body?:{contentType?:string;content?:string}};
export async function confirmOwnedSentItem(token:string,mid:string,from:string,to:string,subject:string,text:string,started:number){
 if(!/^<argus-[a-f0-9]{64}@[a-z0-9.-]+>$/.test(mid))return null;
 const url=new URL("https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages");url.searchParams.set("$filter","internetMessageId eq '"+mid+"'");url.searchParams.set("$top","2");url.searchParams.set("$select","id,conversationId,internetMessageId,isDraft,subject,sentDateTime,from,toRecipients,ccRecipients,bccRecipients,body");
 for(const ms of [0,350,1000]){if(ms)await new Promise(r=>setTimeout(r,ms));const response=await fetch(url,{headers:{Authorization:"Bearer "+token,Prefer:'IdType="ImmutableId", outlook.body-content-type="text"'},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(5000)});if(!response.ok)return null;
 const data=await response.json() as {value?:Row[];"@odata.nextLink"?:string};if(data["@odata.nextLink"]||!Array.isArray(data.value)||data.value.length>1)return null;if(!data.value.length)continue;
 const r=data.value[0],at=Date.parse(r.sentDateTime??""),norm=(s:string)=>s.replace(/\r\n/g,"\n").trimEnd();
 if(r.internetMessageId!==mid||r.isDraft!==false||!r.id||!r.conversationId||r.subject!==subject||!Number.isFinite(at)||at<started-60000||at>Date.now()+60000||addr(r.from?.emailAddress?.address)!==addr(from)||r.toRecipients?.length!==1||addr(r.toRecipients[0].emailAddress?.address)!==addr(to)||r.ccRecipients?.length!==0||r.bccRecipients?.length!==0||r.body?.contentType?.toLowerCase()!=="text"||typeof r.body.content!=="string"||norm(r.body.content)!==norm(text))return null;
 return {messageId:r.id,threadId:r.conversationId};}return null;
}
