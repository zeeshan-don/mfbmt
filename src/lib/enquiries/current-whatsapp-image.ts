import { db } from "../db";
import { canonicalPhone } from "../intake/identity";
import { matchesWaImage,readWaImage } from "../workflow/whatsappImageReceipt";

type Input=Parameters<typeof readWaImage>[0]&{items?:readonly {id?:string}[]};
export async function currentWaImageIds(rows:readonly Input[]):Promise<ReadonlySet<string>>{
 const candidates=rows.filter(r=>Array.isArray(r.items)&&!r.items.length).flatMap(row=>{
  const reading=readWaImage(row);return reading?[{row,reading}]:[];
 });
 if(!candidates.length)return new Set<string>();
 const [policy,inputs]=await Promise.all([
  db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null),
  db.enquiry.findMany({where:{id:{in:candidates.map(x=>x.row.id)}},select:{id:true,contactId:true,Message:{select:{id:true,externalMessageId:true,
   toPhoneNumberId:true,channel:true,direction:true,fromAddress:true,body:true,bodyRetained:true,classification:true,processingStatus:true,rawMeta:true}},
   attachments:{select:{id:true,filename:true,messageId:true,sha256:true,sizeBytes:true,mimeType:true}}}}).catch(()=>[]),
 ]);
 if(policy?.commercialWorkflow!=="OWNER_APPROVAL")return new Set<string>();
 const current=await Promise.all(inputs.map(async input=>{
  const found=candidates.find(x=>x.row.id===input.id),m=input.Message,phone=canonicalPhone(m?.fromAddress);
  if(!found||!m||!phone||input.contactId!==found.row.contactId||input.attachments.length!==1||!matchesWaImage(found.reading.proof,m,input.attachments[0]))return null;
  const [contacts,event]=await Promise.all([
   db.contact.findMany({where:{phone},take:2,select:{id:true,kind:true}}),
   db.webhookEvent.findFirst({where:{provider:"WHATSAPP",externalId:m.externalMessageId,status:{in:["QUEUED","PROCESSED"]}},select:{payloadHash:true}}),
  ]);
  return contacts.length===1&&contacts[0].id===input.contactId&&contacts[0].kind==="UNKNOWN"&&event?.payloadHash===found.reading.proof.providerPayloadSha?input.id:null;
 }).map(p=>p.catch(()=>null)));
 return new Set(current.filter((id):id is string=>!!id));
}
