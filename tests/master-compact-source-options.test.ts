import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db } from "../src/lib/db";
import { ingestInboundMessage,processInboundMessage,extractEnquiryById } from "../src/lib/workflow/enquiry";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";

const ordered = [
  ["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],
  ["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12],
] as const;
const body=["DEAR SIR,","","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.","",
  ...ordered.map(([s,q],i)=>`${i+1}.${s}-${q}NOS`)].join("\n");
async function bound(original:string) {
  const from=randomUUID()+"@example.invalid";
  const buyer=await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,subject:"Request for quotation",body:original});
  const {enquiryId}=await processInboundMessage(messageId);
  if(!enquiryId) throw new Error("Expected new request");
  await extractEnquiryById(enquiryId);
  const message=await db.message.findUniqueOrThrow({where:{id:messageId},include:{_count:{select:{attachments:true}}}});
  const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}});
  const lines=await db.enquiryItem.findMany({where:{enquiryId,retiredAt:null},orderBy:{lineNo:"asc"}});
  return {enquiry,message,buyer,lines,excluded:false,now:new Date()};
}

it("re-proves all seven compact buyer rows as nonbinding sourcing briefs in the actual intake service without authorizing exact stock, commercial selection, or delivery",async()=>{
  const input=await bound(body);
  expect(input.lines.map(l=>[l.description,l.quantity])).toEqual(ordered);
  expect(input.lines.map(l=>procurementReadiness(l).canRequest)).toEqual(ordered.map(()=>false));
  const briefs=sourceBackedOptions(input);
  expect([...briefs.values()].map(b=>[b.description,b.quantity,b.unit]),JSON.stringify(input.lines.map(l=>[l.category,l.specSource,l.reviewStatus,procurementReadiness(l).reasons]))).toEqual(ordered.map(([s,q])=>[s,q,"NOS"]));
  for (const [i,line] of input.lines.entries()) {
    const brief=briefs.get(line.id);
    expect(brief).toMatchObject({kind:"NONBINDING_SUPPLIER_OPTIONS",sourceMessageId:input.message.id,sourceBodyHash:input.message.bodyHash,sourceKey:line.sourceKey,lineNo:i+1});
    expect(brief).not.toHaveProperty("recipient");expect(brief).not.toHaveProperty("price");
  }
  const changed={...input,lines:input.lines.map((l,i)=>i!==0?l:{...l,lineNo:70})};
  expect(sourceBackedOptions(changed).has(input.lines[0].id)).toBe(false);
  expect(sourceBackedOptions({...input,message:{...input.message,bodyHash:"stale"}}).size).toBe(0);
  expect(sourceBackedOptions({...input,excluded:true}).size).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
},45000);

it("does not turn negative or unidentifiable wording into a request while separately handling an unseen, identifiable size",async()=>{
  const source=await bound("Please quote the following items.\n1.SS BOLT 18X65-19NOS\n2.Not a bolt M12-3NOS\n3.Drawing 9876-5NOS");
  expect(source.lines).toHaveLength(3);
  const briefs=sourceBackedOptions(source);
  expect([...briefs.values()].map(b=>b.description)).toEqual(["SS BOLT 18X65"]);
});
