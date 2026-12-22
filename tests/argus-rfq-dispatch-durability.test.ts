import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import {
  dispatchPendingForEnquiry, enqueueUnattendedMessage, reconcileUncertainSourcingMessage,
} from "../src/lib/unattended/planning";
import { cancelLinkedRfqBeforeClaim, claimLinkedRfqDispatch } from "../src/lib/unattended/rfqDispatchLedger";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";

const deliver = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/unattended/transport", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/transport")>(),
  deliverThroughTransport: deliver,
}));

async function seeded(run: (fixture: {
  enquiryId: string;
  messageId: string;
  outboundId: string;
  ledger: () => Promise<{status: string; attempts: number; providerMessageId: string | null; claimToken: string | null; sentAt: Date | null}>;
}) => Promise<void>) {
  assertIsolatedTestEnvironment();
  deliver.mockReset().mockRejectedValue(new Error("Unexpected mocked transport"));
  const org = await rawDb.organization.create({data:{
    slug:"dispatch-durability-" + randomUUID(), name:"Synthetic dispatch", country:"AE", timezone:"Asia/Dubai", defaultCurrency:"AED",
  }});
  await runWithTenant({organizationId:org.id,source:"test"}, async () => {
    const policy = await saveSourcingPolicy({outreachEnabled:true,paused:false});
    const supplier = await db.supplier.create({data:{
      name:"Valve Company",email:"valves@example.test",status:"ACTIVE",identityStatus:"VERIFIED",
    }});
    const enquiry = await db.enquiry.create({data:{publicRef:"TEST-DURABLE",channel:"MANUAL",rawText:"Quote four check valves",currency:"AED",status:"READY"}});
    const item = await db.enquiryItem.create({data:{enquiryId:enquiry.id,lineNo:4,description:"Class 600 wafer check valve",quantity:4,unit:"pcs"}});
    const thread = await db.supplierThread.create({data:{
      enquiryId:enquiry.id,supplierId:supplier.id,supplierEmail:supplier.email!,token:randomUUID(),correlationToken:randomUUID(),
      lines:{create:{organizationId:org.id,enquiryItemId:item.id,lineNo:4,requestedQty:4,unit:"pcs"}},
    }});
    const result = await enqueueUnattendedMessage({
      enquiryId:enquiry.id,threadId:thread.id,kind:"RFQ_INITIAL",round:1,operationKey:"durable-rfq",
      recipient:supplier.email!,subject:"RFQ TEST-DURABLE", body:"Line 4: Class 600 wafer check valve, 4 pcs. Quote delivered price and lead time.",
      policyVersion:policy.version,decision:{permission:"automatic_within_policy"},
    });
    const messageId = result.message!.id, outboundId = result.outboundId!;
    await run({enquiryId: enquiry.id, messageId, outboundId, ledger:()=>rawDb.outboundMessage.findUniqueOrThrow({where:{id:outboundId}})});
  });
}

it("reconciles an accepted ledger left by a crash without re-sending", async () => {
  await seeded(async ({enquiryId,messageId,outboundId,ledger})=>{
    await db.sourcingMessage.update({where:{id:messageId},data:{status:"SENDING"}});
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{
      status:"SENT",attempts:1,sentAt:new Date(),providerMessageId:"provider-accepted",
    }});
    await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({attempted:0,sent:0});
    await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({
      status:"SENT",providerMessageId:"provider-accepted",
    });
    await expect(ledger()).resolves.toMatchObject({status:"SENT",attempts:1});
    expect(deliver).not.toHaveBeenCalled();
  });
});

it("reconciles an exact quota rejection left by a crash without re-sending", async () => {
  await seeded(async ({enquiryId,messageId,outboundId,ledger})=>{
    const quota = "Daily Message / Recipient limit exceeded";
    await db.sourcingMessage.update({where:{id:messageId},data:{status:"SENDING"}});
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{status:"FAILED_SAFE",attempts:1,lastError:quota,nextAttemptAt:null}});
    await dispatchPendingForEnquiry(enquiryId);
    await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({
      status:"FAILED_SAFE",error:quota,
    });
    await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({attempted:0,sent:0});
    await expect(ledger()).resolves.toMatchObject({status:"FAILED_SAFE",attempts:1});
    expect(deliver).not.toHaveBeenCalled();
  });
});

it("does not let a late provider result overwrite owner reconciliation", async () => {
  await seeded(async ({enquiryId,messageId,outboundId,ledger})=>{
    let entered!: () => void, finish!: (outcome: unknown) => void;
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const deferred = new Promise((resolve) => { finish = resolve; });
    deliver.mockImplementationOnce(() => { entered(); return deferred; });
    const running = dispatchPendingForEnquiry(enquiryId);
    // If the setup/claim breaks, fail instead of waiting indefinitely.
    await Promise.race([entering,running.then(()=>{ throw new Error("Mock transport did not start"); })]);
    try {
      await expect(ledger()).resolves.toMatchObject({status:"SENDING",attempts:1,claimToken:expect.any(String)});
      await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({status:"SENDING"});
      await rawDb.outboundMessage.update({where:{id:outboundId},data:{leaseExpiresAt:new Date(0)}});
      await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({uncertain:1,attempted:0});
      await expect(reconcileUncertainSourcingMessage({
        messageId,resolution:"CONFIRMED_NOT_SENT",actorLabel:"Synthetic operator",
      })).resolves.toMatchObject({status:"CANCELLED"});
    } finally {
      finish({outcome:"SENT",providerMessageId:"late-ack"});
    }
    await expect(running).resolves.toMatchObject({attempted:1,sent:0});
    await expect(ledger()).resolves.toMatchObject({status:"CANCELLED",providerMessageId:null,attempts:1});
    await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({status:"CANCELLED"});
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});


it("does not claim a changed workbook manifest or allow a stale cancellation after claim", async () => {
  await seeded(async ({messageId,ledger})=>{
    const row = () => db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}});
    const stale = await row();
    await db.sourcingMessage.update({where:{id:messageId},data:{attachmentsJson:'[{"filename":"changed.xlsx"}]'}});
    await expect(claimLinkedRfqDispatch(stale)).resolves.toBeNull();
    await expect(ledger()).resolves.toMatchObject({status:"PENDING",attempts:0,claimToken:null});
    await db.sourcingMessage.update({where:{id:messageId},data:{attachmentsJson:stale.attachmentsJson}});
    await expect(claimLinkedRfqDispatch(stale)).resolves.toEqual(expect.any(String));
    await expect(cancelLinkedRfqBeforeClaim(stale,"Synthetic stale cancellation")).resolves.toBe(false);
    await expect(ledger()).resolves.toMatchObject({status:"SENDING",attempts:1,claimToken:expect.any(String)});
    await expect(row()).resolves.toMatchObject({status:"SENDING"});
    expect(deliver).not.toHaveBeenCalled();
  });
});

it("rolls back accepted ledger writes when the linked source persistence fails, with no blind retry", async () => {
  await seeded(async ({enquiryId,messageId,outboundId,ledger})=>{
    await rawDb.$executeRaw`CREATE FUNCTION argus_test_fail_linked_rfq() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.status = 'SENT' AND OLD.status = 'SENDING' THEN
         RAISE EXCEPTION 'synthetic terminal record failure';
      END IF; RETURN NEW; END $$`;
    await rawDb.$executeRaw`CREATE TRIGGER argus_test_fail_linked_rfq BEFORE UPDATE ON "SourcingMessage"
      FOR EACH ROW EXECUTE FUNCTION argus_test_fail_linked_rfq()`;
    try {
      deliver.mockResolvedValueOnce({outcome:"SENT",providerMessageId:"provider-accepted-before-fault"});
      await expect(dispatchPendingForEnquiry(enquiryId)).rejects.toThrow(/synthetic terminal record failure/i);
      await expect(ledger()).resolves.toMatchObject({status:"SENDING",providerMessageId:null,attempts:1,claimToken:expect.any(String)});
      await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({status:"SENDING"});
      await rawDb.outboundMessage.update({where:{id:outboundId},data:{leaseExpiresAt:new Date(0)}});
      await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({attempted:0,sent:0,uncertain:1});
      await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({attempted:0,sent:0});
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      await rawDb.$executeRaw`DROP TRIGGER argus_test_fail_linked_rfq ON "SourcingMessage"`;
      await rawDb.$executeRaw`DROP FUNCTION argus_test_fail_linked_rfq()`;
    }
  });
});

it("retains unproved legacy acceptance without labeling it a live automatic send", async () => {
  await seeded(async ({enquiryId,messageId,outboundId})=>{
    await db.sourcingMessage.update({where:{id:messageId},data:{status:"SENDING"}});
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{status:"SENT",attempts:1,sentAt:new Date()}});
    await dispatchPendingForEnquiry(enquiryId);
    const source = await db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}});
    expect(source.status).toBe("SENT");
    expect(JSON.parse(source.decisionJson)).toMatchObject({ledgerRecovery:true,providerAcceptanceUnverified:true});
    expect(deliver).not.toHaveBeenCalled();
  });
});

it("permits only one provider call when two RFQ workers race", async () => {
  await seeded(async ({enquiryId,messageId,ledger})=>{
    deliver.mockResolvedValueOnce({outcome:"SENT",providerMessageId:"one-accepted"});
    const results = await Promise.all([dispatchPendingForEnquiry(enquiryId),dispatchPendingForEnquiry(enquiryId)]);
    expect(results.reduce((sum,r)=>sum+r.attempted,0)).toBe(1);
    expect(results.reduce((sum,r)=>sum+r.sent,0)).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    const accepted = await ledger();
    expect(accepted).toMatchObject({status:"SENT",providerMessageId:"one-accepted",attempts:1});
    const source = await db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}});
    expect(source.sentAt).toBeInstanceOf(Date);
    expect(accepted.sentAt).toEqual(source.sentAt);
    expect(source.providerMessageId).toEqual(accepted.providerMessageId);
    const native = await db.supplierThread.findUniqueOrThrow({where:{id:source.threadId!}});
    expect(native.firstSentAt).toEqual(source.sentAt);
    expect(native.providerMessageId).toEqual(accepted.providerMessageId);
    await expect(dispatchPendingForEnquiry(enquiryId)).resolves.toMatchObject({attempted:0,sent:0});
    expect(deliver).toHaveBeenCalledTimes(1);
    await expect(db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}})).resolves.toMatchObject({status:"SENT"});
  });
});

it("does not overwrite an earlier owner decision when manual outcomes race", async () => {
  await seeded(async ({messageId,outboundId,ledger})=>{
    await db.sourcingMessage.update({where:{id:messageId},data:{status:"UNCERTAIN"}});
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{status:"UNKNOWN",attempts:1}});
    const decisions = await Promise.allSettled((["CONFIRMED_SENT","CONFIRMED_NOT_SENT"] as const).map((resolution)=>
      reconcileUncertainSourcingMessage({messageId,resolution,actorLabel:"Test owner"})));
    expect(decisions.filter((decision)=>decision.status==="fulfilled")).toHaveLength(1);
    const out = await ledger();
    const source = await db.sourcingMessage.findUniqueOrThrow({where:{id:messageId}});
    expect(["SENT","CANCELLED"]).toContain(out.status);
    expect(source.status).toBe(out.status);
    expect(deliver).not.toHaveBeenCalled();
  });
});
