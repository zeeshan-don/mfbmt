import { db } from "../db";
import { parseEmailAddress } from "../intake/identity";
import { integrityMessageSelect } from "../workflow/attachmentIntegrityDiagnostic";
import { currentUnknownImageSender, type UnknownImageRow } from "../workflow/unknownSenderImageHold";
import { currentOfficeScope,firstOfficeFileSelect,readFirstContactOffice } from "../workflow/firstContactOffice";

/** Apply the local-only projection only to the original, still unestablished buyer and still-bound files. */
export async function currentFirstContactOfficeIds(rows:readonly UnknownImageRow[]):Promise<ReadonlySet<string>>{
 const candidates=rows.filter(r=>Array.isArray(r.items)&&!r.items.length).flatMap(row=>{
   const proof=readFirstContactOffice(row);return proof?[proof]:[];
 });
 const out=new Set<string>();
 if(!candidates.length||(await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow!=="OWNER_APPROVAL")return out;
 const enquiries=await db.enquiry.findMany({where:{id:{in:candidates.map(p=>p.enquiryId)}},
   select:{id:true,Message:{select:integrityMessageSelect},attachments:{select:firstOfficeFileSelect}}}).catch(()=>[]);
 const scoped=enquiries.flatMap(e=>{
  const p=candidates.find(p=>p.enquiryId===e.id),addr=e.Message&&currentUnknownImageSender(e.Message);
  return p&&addr&&currentOfficeScope(p,e.Message,e.attachments,addr)?[{p,addr}]:[];
 });
 if(!scoped.length)return out;
 const contacts=await db.contact.findMany({where:{OR:[...new Set(scoped.map(x=>x.addr))].map(email=>({email:{equals:email,mode:"insensitive"}}))},
  select:{id:true,kind:true,email:true}}).catch(()=>null);
 if(!contacts)return out;
 for(const {p,addr} of scoped){
  const exact=contacts.filter(c=>parseEmailAddress(c.email)===addr);
  if(exact.length===1&&exact[0].kind==="UNKNOWN"&&exact[0].id===p.contactId||!exact.length&&p.contactId===null)out.add(p.enquiryId);
 }
 return out;
}
