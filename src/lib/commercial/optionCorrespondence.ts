import { parseJson } from "../json";

export const optionCorrespondenceKinds = [
  "SUPPLIER_OPTIONS_REHEARSAL", "SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL",
];

type Correlation = { purpose?:unknown; commerciallyUsable?:unknown; enquiryId?:unknown; outboundId?:unknown; lineId?:unknown; lines?:unknown;
  sourceFormat?:unknown; attachmentState?:unknown; providerReceivedAt?:unknown; providerNativeReplyId?:unknown };
type Metadata = { mode?:unknown; from?:unknown; lineId?:unknown; members?:unknown };
type Reply = { correlationJson:string|null; inReplyTo:string|null; fromAddress:string; mailboxRole:string|null; mailboxAddress:string|null };
type Outbound = { id:string; relatedId:string|null; recipient:string; providerMessageId:string|null; metadataJson:string };
const id = (x:unknown): x is string => typeof x==="string"&&x.length>0&&x===x.trim();

function ids(single:unknown,multiple:unknown):string[]|null {
  if(multiple===undefined)return id(single)?[single]:null;
  if(!Array.isArray(multiple)||multiple.length===0||!multiple.every(id)||new Set(multiple).size!==multiple.length)return null;
  if(single!=null&&(multiple.length!==1||multiple[0]!==single))return null;
  return multiple;
}

function optionScope(reply:Reply) {
  const c=parseJson<Correlation|null>(reply.correlationJson,null);
  if(c?.purpose!=="OPTION_PROPOSAL_ONLY"||c.commerciallyUsable!==false||
     reply.mailboxRole!=="PROCUREMENT"||!id(c.outboundId)||!id(c.enquiryId))return null;
  return {...c,outboundId:c.outboundId,enquiryId:c.enquiryId};
}

/** Display evidence only. A label cannot create an offer, authorize a price or make a proposal binding. */
export function optionReceipt(reply:Reply) {
  const claim=optionScope(reply);
  if(!claim)return null;
  const lines=ids(claim.lineId,claim.lines);
  return lines&&{outboundId:claim.outboundId,enquiryId:claim.enquiryId,lines};
}

function parentMembers(reply:Reply,out:Outbound,claim:{outboundId:string;enquiryId:string}) {
  if(out.id!==claim.outboundId||out.relatedId!==claim.enquiryId||
     !out.providerMessageId||out.providerMessageId!==reply.inReplyTo?.trim().replace(/^<|>$/g,"")||
     !out.recipient||out.recipient.toLowerCase()!==reply.fromAddress.toLowerCase())return null;
  const meta=parseJson<Metadata|null>(out.metadataJson,null);
  if(meta?.mode!=="OPTIONS_ONLY"||!id(meta.from)||meta.from.toLowerCase()!==reply.mailboxAddress?.toLowerCase()||
     (meta.members!==undefined&&!Array.isArray(meta.members)))return null;
  const members=Array.isArray(meta.members)?meta.members.map(m=>m&&typeof m==="object"?m.lineId:undefined):undefined;
  return ids(meta.lineId,members);
}

export function verifiedOptionCorrespondence(reply:Reply,out:Outbound) {
  const claim=optionReceipt(reply);
  if(!claim)return false;
  const members=parentMembers(reply,out,claim);
  return !!members&&claim.lines.every(line=>members.includes(line));
}

type AttachmentReply=Reply&{receivedAt:Date;matchingStatus:string};
export function scopedOptionAttachmentReceipt(reply:AttachmentReply) {
  const c=optionScope(reply);
  if(c?.sourceFormat!=="options-tabular-attachment-v1"||
     !id(c.providerNativeReplyId)||!/^[a-z0-9_+=./-]{1,512}$/i.test(c.providerNativeReplyId)||
     !(reply.receivedAt instanceof Date)||!Number.isFinite(reply.receivedAt.valueOf())||
     c.providerReceivedAt!==reply.receivedAt.toISOString())return null;
  if(c.attachmentState==="UNRESOLVED"&&reply.matchingStatus==="UNMATCHED"&&Array.isArray(c.lines)&&!c.lines.length&&
     (c.lineId==null||id(c.lineId)))return {outboundId:c.outboundId,enquiryId:c.enquiryId,state:"UNRESOLVED" as const,lines:c.lineId?[c.lineId]:[]};
  if(c.attachmentState!=="PARTIAL"||reply.matchingStatus!=="MATCHED")return null;
  const lines=ids(c.lineId,c.lines);
  return lines&&{outboundId:c.outboundId,enquiryId:c.enquiryId,state:"PARTIAL" as const,lines};
}

export function verifiedOptionAttachmentStatus(reply:AttachmentReply,out:Outbound) {
  const claim=scopedOptionAttachmentReceipt(reply);
  if(!claim)return null;
  const members=parentMembers(reply,out,claim);
  return members&&claim.lines.every(line=>members.includes(line))?claim.state:null;
}
