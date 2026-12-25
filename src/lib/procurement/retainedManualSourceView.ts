import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {isSenderExcluded} from "../workflow/enquiry";
/** Tenant owner correspondence archive for unsupported manual or bearer-link
 * input. The receipt marker is provenance, not a commercial approval. */
export async function readParkedManualSources(org:string,ownerId:string,exactId?:string){
 if(await requireTenantId()!==org||!await db.user.findFirst({where:{organizationId:org,id:ownerId,role:"OWNER",isActive:true},select:{id:true}}))return [];
 const rows=await db.message.findMany({where:{organizationId:org,channel:"MANUAL",direction:"INBOUND",bodyRetained:true,processingStatus:"NEEDS_REVIEW",enquiryId:null,rawMeta:{contains:'"parkedManualSource"'},...(exactId?{id:exactId}:{})},orderBy:[{receivedAt:"desc"},{id:"desc"}],take:exactId?1:50,include:{attachments:{select:{id:true,organizationId:true,filename:true,sha256:true}}}});
 const visible=[];
 for(const row of rows){
  const m=parseJson<{parkedManualSource?:{kind?:string;actorId?:string|null;quoteId?:string|null;contact?:{name?:string;phone?:string|null;email?:string|null}};attachmentFetchIncomplete?:boolean}>(row.rawMeta,{}),p=m.parkedManualSource;
  if(!p||!row.body||(await isSenderExcluded({channel:"MANUAL",from:row.fromAddress})).excluded)continue;
  if(p.kind==="OWNER_MANUAL"){
   if(!p.actorId||p.quoteId!==null||!await db.user.findFirst({where:{organizationId:org,id:p.actorId},select:{id:true}}))continue;
   if((p.contact?.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:p.contact.phone})).excluded)||(p.contact?.email&&(await isSenderExcluded({channel:"EMAIL",from:p.contact.email})).excluded))continue;
  }else if(p.kind==="UNVERIFIED_PUBLIC_SUPPLIER_FORM"){
   if(!p.quoteId||p.actorId!==null||!await db.supplierQuote.findFirst({where:{organizationId:org,id:p.quoteId,sentAt:{not:null}},select:{id:true}}))continue;
  }else continue;
  visible.push({id:row.id,kind:p.kind,quoteId:p.quoteId??null,contact:p.kind==="OWNER_MANUAL"?p.contact??null:null,subject:row.subject,body:row.body,receivedAt:row.receivedAt,attachments:row.attachments.filter(a=>a.organizationId===org).map(({id,filename,sha256})=>({id,filename,sha256})),incomplete:m.attachmentFetchIncomplete===true});
 }
 return visible;
}
