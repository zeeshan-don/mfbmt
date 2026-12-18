import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { enqueueUnattendedMessage, recoverUncoveredRfqLines } from "../src/lib/unattended/planning";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

it("recovers only qualified uncontacted selected lines, ignores pending sends, and is idempotent", async () => {
  const audit = randomUUID();
  const org = await rawDb.organization.create({ data: { slug: audit, name: "Recovery test", country: "AE", timezone: "UTC", defaultCurrency:"AED", email:"procurement@example.test" } });
  try {
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      resetRecordedTransportMessages();
      await db.sourcingPolicy.create({data:{organizationId:org.id,outreachEnabled:true,followUpEnabled:true,sourcingMode:"LEGACY_ENQUIRY"}});
      const enquiry = await db.enquiry.create({data:{publicRef:"ENQ-REC-"+audit,channel:"MANUAL",rawText:"Valve recovery",status:"SOURCING"}});
      const supplier = await db.supplier.create({data:{name:"Qualified Maker",email:"seller@example.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
      const previous = await db.supplier.create({data:{name:"Prior Maker",email:"prior@example.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
      const items = [];
      for (let lineNo=1;lineNo<=3;lineNo++) {
        const item=await db.enquiryItem.create({data:{enquiryId:enquiry.id,lineNo,description:"Gate valve DN25 SS316",quantity:10,unit:"pcs",inventoryStatus:"NONE",quantityToSource:10}});
        items.push(item);
        await db.sourcingDiscoveryLine.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,status:"DONE",resultJson:JSON.stringify({action:"DISCOVER",toSource:10,qualified:[{supplierId:supplier.id,supplierEmail:supplier.email,score:1}]})}});
        await db.sourcingCandidateEvidence.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,supplierId:supplier.id,supplierName:supplier.name,source:"INTERNAL_CATALOG",qualified:true,evidenceJson:JSON.stringify({capabilityText:"Gate valve DN25 SS316"})}});
      }
      await db.sourcingOutreachPlan.create({data:{enquiryId:enquiry.id,status:"FROZEN",hash:"test"}});
      const thread=await db.supplierThread.create({data:{enquiryId:enquiry.id,supplierId:previous.id,supplierEmail:previous.email!,token:audit,correlationToken:"past-"+audit}});
      await db.supplierThreadLine.create({data:{threadId:thread.id,enquiryItemId:items[2].id,lineNo:3,requestedQty:10,unit:"pcs"}});
      const held = await enqueueUnattendedMessage({enquiryId:enquiry.id,threadId:thread.id,kind:"RFQ_INITIAL",round:1,operationKey:"prior-"+audit,recipient:previous.email!,subject:"Existing RFQ",body:"Do not send",policyVersion:null,decision:{addedLineNos:[3]}});
      await db.sourcingMessage.update({where:{id:held.message!.id},data:{status:"FAILED_SAFE"}});
      const reminder = await enqueueUnattendedMessage({enquiryId:enquiry.id,threadId:thread.id,kind:"REMINDER",round:1,operationKey:"reminder-"+audit,recipient:previous.email!,subject:"Existing reminder",body:"Do not send",policyVersion:null,decision:{}});
      await expect(recoverUncoveredRfqLines({enquiryId:enquiry.id,enquiryItemIds:["not-this-enquiry"]})).rejects.toThrow(/active and belong/);
      const result = await recoverUncoveredRfqLines({enquiryId:enquiry.id,enquiryItemIds:[items[0].id,items[2].id]});
      expect(result).toMatchObject({addedLines:1,createdMessages:1,dispatch:{attempted:1}});
      const messages = getRecordedTransportMessages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({kind:"RFQ_INITIAL",simulated:true,to:supplier.email});
      const generated=await db.sourcingMessage.findUniqueOrThrow({where:{id:result.messageIds[0]}});
      expect(JSON.parse(generated.decisionJson).addedLineNos).toEqual([1]);
      expect(await db.sourcingMessage.findUnique({where:{id:reminder.message!.id},select:{status:true}})).toEqual({status:"QUEUED"});
      expect(await db.sourcingMessage.findUnique({where:{id:held.message!.id},select:{status:true}})).toEqual({status:"FAILED_SAFE"});
      expect(await recoverUncoveredRfqLines({enquiryId:enquiry.id,enquiryItemIds:[items[0].id,items[2].id]})).toMatchObject({createdMessages:0,dispatch:{attempted:0}});
      expect(getRecordedTransportMessages()).toHaveLength(1);
    });
  } finally { await rawDb.organization.delete({where:{id:org.id}}); await rawDb.$disconnect(); }
},30_000);
