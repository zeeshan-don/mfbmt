import {db} from "../../src/lib/db";
import {randomUUID} from "node:crypto";
/** Reconstruct ONLY the two previously recorded RFQ relationships for a new invented tenant;
 * fixture row IDs are new. This never invokes research, ranking, a provider or the RFQ dispatcher. */
export async function seedRecordedGeminiRfqContext(org:string,sender:string){
 if(process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Isolated recording required");
 const e=await db.enquiry.findFirstOrThrow({where:{organizationId:org}}),lines=await db.enquiryItem.findMany({where:{enquiryId:e.id},orderBy:{lineNo:"asc"}});
 if(lines.length!==7||lines.some(l=>!l.inventoryCheckedAt||!l.quantity||!l.sourceKey))throw Error("Seven reconstructed synthetic demand and stock rows required");
 // Materialize the earlier shortage/discovery state without running a search or ranking service.
 if(lines.some(l=>l.quantityToSource!==l.quantity||l.quantityFromStock!==0))throw Error("The source fixture does not match the prior all-shortage case");
 const sentAt=new Date();
 await db.sourcingDiscoveryLine.createMany({data:lines.map(l=>({organizationId:org,enquiryId:e.id,enquiryItemId:l.id,status:"DONE",completedAt:sentAt,resultJson:JSON.stringify({action:"DISCOVER",stockQty:l.quantityFromStock,toSource:l.quantityToSource,syntheticPriorContext:true})}))});
 for(const n of [1,2]){
  const recipient="quotes@vendor-"+n+".test",supplier=await db.supplier.findFirstOrThrow({where:{organizationId:org,email:recipient}}),token=randomUUID().replace(/-/g,"");
  const subject="Rebuilt RFQ "+e.publicRef+" [ARGUS-RFQ:"+token+"]",providerMessageId="rec-rebuilt-"+token,providerThreadId="rec-thread-"+token;
  const t=await db.supplierThread.create({data:{organizationId:org,enquiryId:e.id,supplierId:supplier.id,supplierEmail:recipient,status:"AWAITING",token,correlationToken:token,subject,providerMessageId,providerThreadId,firstSentAt:sentAt}});
  await db.supplierThreadLine.createMany({data:lines.map(l=>({organizationId:org,threadId:t.id,enquiryItemId:l.id,lineNo:l.lineNo,requestedQty:l.quantity!,unit:l.unit!}))});
  const operationKey="fixture-rebuild:"+e.id+":"+t.id,body=lines.map(l=>"Line "+l.lineNo+" | "+l.description+" | Qty "+l.quantity+" "+l.unit).join("\n");
  const outbound=await db.outboundMessage.create({data:{organizationId:org,operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient,subject,body,status:"SENT",sentAt,providerMessageId,providerThreadId,metadataJson:JSON.stringify({syntheticPriorContext:true})}});
  await db.sourcingMessage.create({data:{organizationId:org,enquiryId:e.id,threadId:t.id,kind:"RFQ_INITIAL",operationKey,status:"SENT",recipient,subject,body,sentAt,mailboxRole:"PROCUREMENT",senderAddress:sender,outboundMessageId:outbound.id,providerMessageId,providerThreadId,decisionJson:JSON.stringify({providerSimulated:true,syntheticPriorContext:true,rfqLineSnapshot:lines.map(l=>({enquiryItemId:l.id,lineNo:l.lineNo,description:l.description,quantity:l.quantity,unit:l.unit,toSource:l.quantityToSource,fromStock:l.quantityFromStock,supplierIds:[supplier.id]}))})}});
 }
}
