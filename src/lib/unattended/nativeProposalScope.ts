import type { Prisma } from "@prisma/client";
import { parseJson } from "../json";
import { provisionalFastenerQuoteFields } from "./supplierRfq";

type Client=Pick<Prisma.TransactionClient,"sourcingMessage"|"enquiryItem">;
export const provisionalOfferReason="Supplier pricing is retained as a non-binding proposal: the request did not establish the final product specification.";
type Row={enquiryItemId?:unknown;provisionalQuoteFields?:unknown};
const key=(thread:string,item:string)=>thread+"|"+item;
// A bound proposal stays a proposal on that thread. An independently specified new
// buyer request can use a new thread; edits or a later cheap quote cannot amend
// what this supplier was actually asked to price.
export async function loadNativeProposalScope(client:Client,enquiryId:string,ownerWorkflow:boolean){
  const [sent,items]=await Promise.all([
    client.sourcingMessage.findMany({where:{enquiryId,threadId:{not:null},kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:{in:["SENT","SENDING","UNKNOWN","UNCERTAIN"]}},select:{threadId:true,decisionJson:true}}),
    ownerWorkflow?client.enquiryItem.findMany({where:{enquiryId,retiredAt:null},select:{id:true,fastenerSpecJson:true}}):Promise.resolve([]),
  ]);
  const current=new Set(items.filter(i=>provisionalFastenerQuoteFields(i.fastenerSpecJson,true).length>0).map(i=>i.id)),frozen=new Set<string>();
  for(const message of sent){
    if(!message.threadId)continue;
    const rows=parseJson<{rfqLineSnapshot?:unknown}>(message.decisionJson,{})?.rfqLineSnapshot;
    if(!Array.isArray(rows))continue;
    for(const entry of rows){
      const r=entry as Row|null;
      if(!r||typeof r.enquiryItemId!=="string"||!Object.prototype.hasOwnProperty.call(r,"provisionalQuoteFields"))continue;
      if(!Array.isArray(r.provisionalQuoteFields)||r.provisionalQuoteFields.length)frozen.add(key(message.threadId,r.enquiryItemId));
    }
  }
  return (thread:string,item:string)=>current.has(item)||frozen.has(key(thread,item));
}
