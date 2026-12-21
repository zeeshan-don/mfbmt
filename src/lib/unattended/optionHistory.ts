import type { Prisma } from "@prisma/client";
import { optionCapabilityMatches } from "./optionSourcingBasis";
import { normalizeOutreachEmail } from "./outreachShortlist";

export type HistorySignal={kind:"FULFILLED_PURCHASE"|"PRIOR_WRITTEN_QUOTE"|"WORKSPACE_CATALOGUE";recordId:string;observedAt:string;previousResponseHours?:number;metRecordedDeliveryDate?:boolean};
export type OptionLead={supplierId:string|null;name:string;signals:HistorySignal[];hasCurrentFirstPartyProof:boolean;
 researchDomain?:string;officialPage?:string;observedAt?:string};
type Scope={organizationId:string;enquiryId:string;excluded:ReadonlySet<string>;now:Date};
const scopedSeller=(organizationId:string)=>({select:{id:true,name:true,email:true,notes:true,contacts:{where:{organizationId},select:{email:true},orderBy:[{isPrimary:"desc" as const},{id:"asc" as const}]}}});
type Seller={id:string;name:string;email:string|null;notes:string|null;contacts:{email:string|null}[]};
function denied(address:string,excluded:ReadonlySet<string>) {
 const [_,domain]=address.split("@");return excluded.has(address)||Boolean(domain&&(excluded.has(domain)||excluded.has("@"+domain)));
}
export function optionHistoryRank(lead:OptionLead){
 const unique=new Set(lead.signals.map(s=>s.kind));
 // Real historical performance is a tie-breaker, never an authority to quote.
 return (lead.hasCurrentFirstPartyProof?(lead.supplierId?16:8):0)+(unique.has("FULFILLED_PURCHASE")?4:0)+
  (unique.has("PRIOR_WRITTEN_QUOTE")?2:0)+(unique.has("WORKSPACE_CATALOGUE")?1:0);
}
export function compareOptionLeads(a:OptionLead,b:OptionLead){
 const metric=(l:OptionLead)=>{const signal=l.signals.find(x=>x.metRecordedDeliveryDate!==undefined);return signal?.metRecordedDeliveryDate===true?2:signal?.metRecordedDeliveryDate===false?0:1;};
 const hours=(l:OptionLead)=>l.signals.find(x=>x.previousResponseHours!==undefined)?.previousResponseHours;
 const aHours=hours(a),bHours=hours(b);
 return optionHistoryRank(b)-optionHistoryRank(a)||metric(b)-metric(a)||
  (Number(aHours===undefined)-Number(bHours===undefined))||(aHours!==undefined&&bHours!==undefined?aHours-bHours:0)||
  (b.signals.at(0)?.observedAt??"").localeCompare(a.signals.at(0)?.observedAt??"")||a.name.localeCompare(b.name)||(a.supplierId??a.researchDomain??"").localeCompare(b.supplierId??b.researchDomain??"");
}
type Quantity={toString():string}|number;
type Receipt={quantityAccepted:Quantity;quantityRejected:Quantity;condition:string;discrepancyType:string|null;
 goodsReceipt:{supplierId:string;purchaseOrderId:string;receivedAt:Date}};
export function confirmedFulfilment(quantity:Quantity,purchaseOrderId:string,supplierId:string,rows:Receipt[],now:Date){
 if(!rows.length||rows.length>100)return null;
 const scale=(v:Quantity)=>{const n=Number(v.toString()),r=Math.round(n*10000);return Number.isFinite(n)&&n>=0&&Number.isSafeInteger(r)?r:null;};
 const ordered=scale(quantity);if(!ordered)return null;
 let accepted=0,last=0;
 for(const r of rows){
  const at=r.goodsReceipt.receivedAt.valueOf(),a=scale(r.quantityAccepted),j=scale(r.quantityRejected);
  if(!Number.isFinite(at)||at>now.valueOf()||a===null||j!==0||r.discrepancyType||r.condition!=="OK"||
    r.goodsReceipt.supplierId!==supplierId||r.goodsReceipt.purchaseOrderId!==purchaseOrderId)return null;
  accepted+=a;if(!Number.isSafeInteger(accepted))return null;last=Math.max(last,at);
 }
 return accepted>=ordered&&last?new Date(last):null;
}
export function rankOptionLeads(leads:Iterable<OptionLead>):OptionLead[] {
 return Array.from(leads).sort(compareOptionLeads).slice(0,10);
}
/** Historical tenant records are leads, not current offers. No price, balance, availability,
 * promised delivery or cross-customer detail is copied into the new enquiry. */
export async function findOptionHistory(c:Prisma.TransactionClient,i:Scope,description:string,buyer:string):Promise<Map<string,OptionLead>>{
 const leads=new Map<string,OptionLead>();
 if(!description.trim()||description.length>200)return leads;
 const {organizationId}=i,seller=scopedSeller(organizationId),contains={contains:description,mode:"insensitive" as const};
 const eligible={organizationId,status:"ACTIVE",doNotContact:false,bouncedAt:null,isDemo:false};
 const [catalogue,quotes,orders]=await Promise.all([
  c.supplierProduct.findMany({where:{organizationId,isDemo:false,title:contains,lastSeenAt:{lte:i.now},supplier:eligible},
   select:{id:true,title:true,lastSeenAt:true,supplier:seller},orderBy:[{lastSeenAt:"desc"},{id:"asc"}],take:40}),
  c.supplierQuoteItem.findMany({where:{organizationId,description:contains,unitPrice:{gt:0},quote:{organizationId,status:"RESPONDED",respondedAt:{lte:i.now},
   supplier:eligible,OR:[{enquiryId:{not:i.enquiryId}},{enquiryId:null,enquiryItem:{is:{organizationId,enquiryId:{not:i.enquiryId}}}}]}},
   select:{id:true,description:true,quote:{select:{sentAt:true,respondedAt:true,supplier:seller}}},orderBy:[{quote:{respondedAt:"desc"}},{id:"asc"}],take:40}),
  c.purchaseOrderLine.findMany({where:{organizationId,description:contains,purchaseOrder:{organizationId,status:{in:["RECEIVED","COMPLETED"]},
   sentAt:{lte:i.now},supplier:eligible}},select:{id:true,description:true,quantity:true,purchaseOrderId:true,
   receiptLines:{where:{organizationId,goodsReceipt:{organizationId}},orderBy:{id:"asc"},take:101,select:{quantityAccepted:true,quantityRejected:true,condition:true,discrepancyType:true,goodsReceipt:{select:{supplierId:true,purchaseOrderId:true,receivedAt:true}}}},
   purchaseOrder:{select:{expectedDeliveryDate:true,supplier:seller}}},
   orderBy:[{purchaseOrder:{sentAt:"desc"}},{id:"asc"}],take:40}),
 ]);
 function add(s:Seller,desc:string,kind:HistorySignal["kind"],id:string,at:Date|null,metrics:Partial<Pick<HistorySignal,"previousResponseHours"|"metRecordedDeliveryDate">>={}){
  if(!at||!optionCapabilityMatches(description,desc)||!s.name.trim()||/test only|do not use|\bsample\b/i.test([s.name,s.notes].join(" ")))return;
  const addresses=[s.email,...s.contacts.map(r=>r.email)].map(a=>normalizeOutreachEmail(a)).filter((a):a is string=>Boolean(a));
  if(addresses.includes(buyer)||addresses.some(a=>denied(a,i.excluded)))return;
  const lead=leads.get(s.id)??{supplierId:s.id,name:s.name,signals:[],hasCurrentFirstPartyProof:false};
  if(!lead.signals.some(sig=>sig.kind===kind))lead.signals.push({kind,recordId:id,observedAt:at.toISOString(),...metrics});
  lead.signals.sort((a,b)=>b.observedAt.localeCompare(a.observedAt));leads.set(s.id,lead);
 }
 for(const x of catalogue)add(x.supplier,x.title,"WORKSPACE_CATALOGUE",x.id,x.lastSeenAt);
 for(const x of quotes){const {sentAt,respondedAt}=x.quote;
  const hours=sentAt&&respondedAt&&respondedAt>=sentAt?(respondedAt.getTime()-sentAt.getTime())/3600000:null;
  add(x.quote.supplier,x.description,"PRIOR_WRITTEN_QUOTE",x.id,respondedAt,hours===null?{}:{previousResponseHours:Math.round(hours*10)/10});}
 for(const x of orders){const supplier=x.purchaseOrder.supplier,received=confirmedFulfilment(x.quantity,x.purchaseOrderId,supplier.id,x.receiptLines,i.now);
  if(received)add(supplier,x.description,"FULFILLED_PURCHASE",x.id,received,x.purchaseOrder.expectedDeliveryDate?
   {metRecordedDeliveryDate:received.toISOString().slice(0,10)<=x.purchaseOrder.expectedDeliveryDate.toISOString().slice(0,10)}:{});}
 return leads;
}
