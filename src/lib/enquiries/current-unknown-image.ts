import { db } from "../db";
import { parseEmailAddress } from "../intake/identity";
import { integrityMessageSelect } from "../workflow/attachmentIntegrityDiagnostic";
import { currentUnknownImageSender,matchesCurrentUnknownImageHold,readUnknownImageHold,unknownImageFileSelect,type UnknownImageRow } from "../workflow/unknownSenderImageHold";

/** A stale marker never conceals a newly established contact or a source fault. */
export async function currentUnknownImageIds(rows:readonly UnknownImageRow[]):Promise<ReadonlySet<string>>{
 const eligible=rows.filter(r=>Array.isArray(r.items)&&!r.items.length&&readUnknownImageHold(r));
 const visible=new Set<string>();
 if(!eligible.length||(await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow!=="OWNER_APPROVAL")return visible;
 const sources=await db.enquiry.findMany({where:{id:{in:eligible.map(r=>r.id)}},select:{id:true,Message:{select:integrityMessageSelect},attachments:{select:unknownImageFileSelect}}}).catch(()=>[]);
 const scoped=sources.flatMap(s=>{
  const candidate=eligible.find(r=>r.id===s.id),p=candidate&&readUnknownImageHold(candidate);
  const sender=s.Message&&currentUnknownImageSender(s.Message);
  return p&&sender&&matchesCurrentUnknownImageHold(p,s.Message,s.attachments,sender)?[{id:s.id,sender,contactId:p.contactId}]:[];
 });
 if(!scoped.length)return visible;
 const addresses=[...new Set(scoped.map(x=>x.sender))];
 const contacts=await db.contact.findMany({where:{OR:addresses.map(email=>({email:{equals:email,mode:"insensitive"}}))},select:{id:true,email:true,kind:true}}).catch(()=>null);
 if(!contacts)return visible;
 for(const x of scoped){
  const matches=contacts.filter(c=>parseEmailAddress(c.email)===x.sender);
  if((matches.length===0 && x.contactId===null)||(matches.length===1 && matches[0].id===x.contactId && matches[0].kind==="UNKNOWN"))visible.add(x.id);
 }
 return visible;
}
