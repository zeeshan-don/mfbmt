import type { Prisma } from "@prisma/client";
import { optionCapabilityMatches } from "./optionSourcingBasis";
import { normalizeOutreachEmail } from "./outreachShortlist";

export type HistorySignal={kind:"FULFILLED_PURCHASE"|"PRIOR_WRITTEN_QUOTE"|"WORKSPACE_CATALOGUE";recordId:string;observedAt:string};
export type OptionLead={supplierId:string;name:string;signals:HistorySignal[];hasCurrentFirstPartyProof:boolean};
type Scope={organizationId:string;enquiryId:string;excluded:ReadonlySet<string>;now:Date};
const seller={select:{id:true,name:true,email:true,notes:true,contacts:{select:{email:true},orderBy:[{isPrimary:"desc" as const},{id:"asc" as const}]}}};
type Seller={id:string;name:string;email:string|null;notes:string|null;contacts:{email:string|null}[]};
function denied(address:string,excluded:ReadonlySet<string>) {
 const [_,domain]=address.split("@");return excluded.has(address)||Boolean(domain&&(excluded.has(domain)||excluded.has("@"+domain)));
}
export function optionHistoryRank(lead:OptionLead){
 const unique=new Set(lead.signals.map(s=>s.kind));
 // Real historical performance is a tie-breaker, never an authority to quote.
 return (lead.hasCurrentFirstPartyProof?16:0)+(unique.has("FULFILLED_PURCHASE")?4:0)+
  (unique.has("PRIOR_WRITTEN_QUOTE")?2:0)+(unique.has("WORKSPACE_CATALOGUE")?1:0);
}
export function rankOptionLeads(leads:Iterable<OptionLead>):OptionLead[] {
 return Array.from(leads).sort((a,b)=>optionHistoryRank(b)-optionHistoryRank(a)||
  (b.signals.at(0)?.observedAt??"").localeCompare(a.signals.at(0)?.observedAt??"")||a.name.localeCompare(b.name)||a.supplierId.localeCompare(b.supplierId)).slice(0,10);
}
/** Historical tenant records are leads, not current offers. No price, balance, availability,
 * promised delivery or cross-customer detail is copied into the new enquiry. */
export async function findOptionHistory(c:Prisma.TransactionClient,i:Scope,description:string,buyer:string):Promise<Map<string,OptionLead>>{
 const leads=new Map<string,OptionLead>();
 if(!description.trim()||description.length>200)return leads;
 const {organizationId}=i,contains={contains:description,mode:"insensitive" as const};
 const eligible={organizationId,status:"ACTIVE",doNotContact:false,bouncedAt:null,isDemo:false};
 const [catalogue,quotes,orders]=await Promise.all([
  c.supplierProduct.findMany({where:{organizationId,isDemo:false,title:contains,lastSeenAt:{lte:i.now},supplier:eligible},
   select:{id:true,title:true,lastSeenAt:true,supplier:seller},orderBy:[{lastSeenAt:"desc"},{id:"asc"}],take:40}),
  c.supplierQuoteItem.findMany({where:{organizationId,description:contains,unitPrice:{gt:0},quote:{organizationId,status:"RESPONDED",respondedAt:{lte:i.now},
   supplier:eligible,OR:[{enquiryId:{not:i.enquiryId}},{enquiryId:null,enquiryItem:{is:{organizationId,enquiryId:{not:i.enquiryId}}}}]}},
   select:{id:true,description:true,quote:{select:{respondedAt:true,supplier:seller}}},orderBy:[{quote:{respondedAt:"desc"}},{id:"asc"}],take:40}),
  c.purchaseOrderLine.findMany({where:{organizationId,description:contains,purchaseOrder:{organizationId,status:{in:["RECEIVED","COMPLETED"]},
   sentAt:{lte:i.now},supplier:eligible}},select:{id:true,description:true,purchaseOrder:{select:{sentAt:true,supplier:seller}}},
   orderBy:[{purchaseOrder:{sentAt:"desc"}},{id:"asc"}],take:40}),
 ]);
 function add(s:Seller,desc:string,kind:HistorySignal["kind"],id:string,at:Date|null){
  if(!at||!optionCapabilityMatches(description,desc)||!s.name.trim()||/test only|do not use|\bsample\b/i.test([s.name,s.notes].join(" ")))return;
  const addresses=[s.email,...s.contacts.map(r=>r.email)].map(a=>normalizeOutreachEmail(a)).filter((a):a is string=>Boolean(a));
  if(addresses.includes(buyer)||addresses.some(a=>denied(a,i.excluded)))return;
  const lead=leads.get(s.id)??{supplierId:s.id,name:s.name,signals:[],hasCurrentFirstPartyProof:false};
  if(!lead.signals.some(sig=>sig.kind===kind))lead.signals.push({kind,recordId:id,observedAt:at.toISOString()});
  lead.signals.sort((a,b)=>b.observedAt.localeCompare(a.observedAt));leads.set(s.id,lead);
 }
 for(const x of catalogue)add(x.supplier,x.title,"WORKSPACE_CATALOGUE",x.id,x.lastSeenAt);
 for(const x of quotes)add(x.quote.supplier,x.description,"PRIOR_WRITTEN_QUOTE",x.id,x.quote.respondedAt);
 for(const x of orders)add(x.purchaseOrder.supplier,x.description,"FULFILLED_PURCHASE",x.id,x.purchaseOrder.sentAt);
 return leads;
}
