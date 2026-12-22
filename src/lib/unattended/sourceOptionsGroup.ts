import { createHash } from "node:crypto";
import type { OptionPacket } from "./sourceOptionsHandoff";

export type OptionMember=Pick<OptionPacket,"operationKey"|"sourceLineKey"|"lineId"|"lineNo"|"description"|"requestedQuantity"|"requestUnit"|"inventoryBasis">;
type Meta={ mode?:string; sourceLineKey?:string; hash?:string; supplierId?:string; from?:string; correlation?:string; lineId?:string; members?:OptionMember[] };
export type OptionReservation={operationKey:string;recipient:string;meta:Meta};
export type GroupRequest={members:OptionPacket[];tenant:string;enquiryId:string;supplierId:string;from:string;to:string;operationKey:string;correlation:string;subject:string;text:string;html:string};
export type {Meta as OptionMetadata};
export const hashPacket=(p:unknown)=>createHash("sha256").update(JSON.stringify(p)).digest("hex");
const esc=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const fields=(p:OptionPacket):OptionMember=>({operationKey:p.operationKey,sourceLineKey:p.sourceLineKey,lineId:p.lineId,lineNo:p.lineNo,description:p.description,requestedQuantity:p.requestedQuantity,requestUnit:p.requestUnit,inventoryBasis:p.inventoryBasis});
export const groupMeta=(g:GroupRequest):Meta=>({mode:"OPTIONS_ONLY",supplierId:g.supplierId,from:g.from,hash:hashPacket(g),correlation:g.correlation,members:g.members.map(fields),...(g.members.length===1?{sourceLineKey:g.members[0].sourceLineKey,lineId:g.members[0].lineId}:{})});
export function buildOptionsGroup(packets:readonly OptionPacket[]):GroupRequest|null{
 const members=[...packets].sort((a,b)=>a.lineNo-b.lineNo||a.operationKey.localeCompare(b.operationKey)),p=members[0];
 if(!p||members.length>50||members.some(m=>m.tenant!==p.tenant||m.enquiryId!==p.enquiryId||m.supplierId!==p.supplierId||m.to!==p.to||m.from!==p.from||m.sourceBodyHash!==p.sourceBodyHash||m.policyVersion!==p.policyVersion)||
 new Set(members.map(m=>m.sourceLineKey)).size!==members.length||new Set(members.map(m=>m.lineNo)).size!==members.length)return null;
 const common={members,tenant:p.tenant,enquiryId:p.enquiryId,supplierId:p.supplierId,from:p.from,to:p.to};
 if(members.length===1)return {...common,operationKey:"options-rehearsal:"+p.operationKey,correlation:p.correlation,subject:p.subject,text:p.text,html:p.html};
 const h=hashPacket(["options-group-v1",...members.map(m=>m.operationKey).sort()]),correlation=h.slice(0,32);
 const subject="Nonbinding request for quotation [ARGUS-OPTIONS:"+correlation+"]";
 const blocks=["Dear Sales Team,","Please quote the following items as described. Keep the numbered references in your reply.",
 ...members.map(m=>"Line "+m.lineNo+": "+m.description+"\n"+(m.inventoryBasis==="MARKET_RESEARCH_NO_STOCK_CLAIM"?"Buyer-stated quantity for market research only: ":"Requested quantity: ")+m.requestedQuantity+" "+m.requestUnit+"."+
 (m.inventoryBasis==="MARKET_RESEARCH_NO_STOCK_CLAIM"?" This is not a confirmed shortage.":"")+"\n"+m.supplierQuestion),
 "For each option, please state the exact specification and deviations, unit price and currency, quoted quantity and unit, available quantity, minimum order and pack size, standard and express lead times, delivery charges and terms, and quotation validity. Please retain the reference in the subject.",
 "This is a request for information, not a purchase order or approval of any product.","Thank you,\nProcurement"];
 return {...common,operationKey:"options-rehearsal-group:"+h,correlation,subject,text:blocks.join("\n\n"),html:blocks.map(s=>"<p>"+esc(s).replace(/\n/g,"<br>")+"</p>").join("")};
}
// Reserve under the enquiry lock. Membership is immutable once a distinct
// provider operation exists, even across restart, partial delivery or changes.
export function planOptionReservations(packets:readonly OptionPacket[],prior:readonly OptionReservation[],
 retiredKeys:ReadonlySet<string>=new Set()){
 // An obsolete operation frees capacity, not its existing idempotency key.
 // If the same group is ever eligible again, consider other suppliers before
 // consuming capacity with a group the outbound ledger cannot claim.
 let remaining=packets;
 for(;;){
  const groups=planActiveReservations(remaining,prior);
  const retiredMembers=new Set(groups.filter(g=>retiredKeys.has(g.operationKey)).flatMap(g=>g.members.map(m=>m.operationKey)));
  if(!retiredMembers.size)return groups;
  const next=remaining.filter(p=>!retiredMembers.has(p.operationKey));
  if(next.length===remaining.length)return groups.filter(g=>!retiredKeys.has(g.operationKey));
  remaining=next;
 }
}
function planActiveReservations(packets:readonly OptionPacket[],prior:readonly OptionReservation[]){
 const groups:GroupRequest[]=[],pending=new Map<string,OptionPacket[]>(),occupied=new Map<string,{supplier?:string;to:string}[]>();
 const at=new Map(packets.map(p=>[p.operationKey,p]));
 for(const r of prior){
  const members=r.meta.members;
  const keys=Array.isArray(members)&&members.length?members.map(m=>m?.sourceLineKey):(r.meta.sourceLineKey?[r.meta.sourceLineKey]:[]);
  // An older/corrupt operation cannot safely be assigned to any line.
  if(!keys.length||keys.some(k=>!k))return [];
  for(const k of new Set(keys))occupied.set(k,[...(occupied.get(k)??[]),{supplier:r.meta.supplierId,to:r.recipient}]);
  if(!members?.length)continue;
  const live=members.map(m=>at.get(m.operationKey));if(!live.every((p):p is OptionPacket=>!!p))continue;
  const current=buildOptionsGroup(live);
  if(current&&current.operationKey===r.operationKey&&current.to===r.recipient&&hashPacket(current)===r.meta.hash)groups.push(current);
 }
 for(const p of packets){
  const used=occupied.get(p.sourceLineKey)??[];
  if(used.length>=p.contactLimit||used.some(r=>r.supplier===p.supplierId||r.to===p.to))continue;
  occupied.set(p.sourceLineKey,[...used,{supplier:p.supplierId,to:p.to}]);
  const key=JSON.stringify([p.tenant,p.enquiryId,p.supplierId,p.to,p.from,p.sourceBodyHash,p.policyVersion]);
  pending.set(key,[...(pending.get(key)??[]),p]);
 }
 for(const packets of pending.values()){const g=buildOptionsGroup(packets);if(g)groups.push(g);}
 return groups;
}

