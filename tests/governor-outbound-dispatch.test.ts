import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
import { configureRecordingTransport, getRecordedTransportMessages, getRecordingProviderReceipts, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";
import { nativeFrozenRfqFixture } from "./fixtures/nativeRfqDraft";

const fakeReview = vi.hoisted(() => vi.fn());
const rollout = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/lib/ai/governor", async original => ({
  ...await original<typeof import("../src/lib/ai/governor")>(), governorEnabled: () => rollout.enabled, reviewWithGovernor: fakeReview,
}));

afterEach(() => {
  configureRecordingTransport(null);
  resetRecordedTransportMessages();
  fakeReview.mockReset();
  rollout.enabled = false;
  vi.unstubAllEnvs();
});

it("the real native dispatch holds contradicted source and drafts, then sends only the restored immutable draft once", async () => {
  assertIsolatedTestEnvironment();
  const key = randomUUID().slice(0, 8);
  const org = await rawDb.organization.create({ data: {
    slug: `governor-dispatch-${key}`, name: "Governor Dispatch Test", country: "AE",
    timezone: "Asia/Dubai", defaultCurrency: "AED", status: "ACTIVE",
  } });
  configureRecordingTransport({ mode: "record" });
  await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
    const fixture=await nativeFrozenRfqFixture(org.id),exact={exactRfqMessageIds:[fixture.messageId]};
    vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");
    const original=await db.sourcingMessage.findUniqueOrThrow({where:{id:fixture.messageId}});
    const item=await db.enquiryItem.findFirstOrThrow({where:{organizationId:org.id,enquiryId:fixture.enquiryId},orderBy:{lineNo:"asc"}});
    expect(await fixture.ledger()).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null});
    const held=async()=>expect(await enquiryRfqSendAttention(org.id,fixture.enquiryId)).toEqual([{status:"GOVERNOR_HOLD",lineNumbers:[1,2]}]);

    // Current source quantity no longer agrees with the frozen source row.
    // This is independently denied before any provider attempt, without a model.
    await db.enquiryItem.update({where:{id:item.id},data:{quantity:item.quantity!+1}});
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:0,blocked:1,sent:0});
    expect(fakeReview).not.toHaveBeenCalled();expect(getRecordedTransportMessages()).toHaveLength(0);await held();
    expect(await fixture.ledger()).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null});
    await db.enquiryItem.update({where:{id:item.id},data:{quantity:item.quantity}});
    rollout.enabled=true;

    // A wrong specification is not the retained chosen draft. The actual
    // outbound Governor must ground its BLOCK in the changed text and cache
    // the hold without consuming a provider attempt.
    expect(original.body).toContain("Gate valve DN25 SS316");
    const contradicted=original.body.replace("Gate valve DN25 SS316","Gate valve DN15 SS316");
    expect(contradicted).not.toBe(original.body);
    await db.sourcingMessage.update({where:{id:fixture.messageId},data:{body:contradicted}});
    await db.outboundMessage.update({where:{id:fixture.outboundId},data:{body:contradicted}});
    fakeReview.mockResolvedValueOnce({ok:true,data:{decision:"BLOCK",issue:"WRONG_SPEC",draftExcerpt:"Gate valve DN15 SS316"}});
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:0,blocked:1,sent:0});
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:0,blocked:1,sent:0});
    expect(fakeReview).toHaveBeenCalledTimes(1);
    expect(getRecordedTransportMessages()).toHaveLength(0);expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(0);
    expect(await fixture.ledger()).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null});await held();

    // Even a misleading later PASS on the same concordantly modified pair
    // cannot override the immutable original freeze bytes. Expire only the
    // diagnostics cache, not the source/plan/operation or either ledger.
    const blocked=await db.sourcingMessage.findUniqueOrThrow({where:{id:fixture.messageId}}),decision=JSON.parse(blocked.decisionJson);
    await db.sourcingMessage.update({where:{id:fixture.messageId},data:{decisionJson:JSON.stringify({...decision,outboundGovernor:{...decision.outboundGovernor,checkedAt:Date.now()-3600001}})}});
    fakeReview.mockResolvedValueOnce({ok:true,data:{decision:"PASS",issue:"NONE",draftExcerpt:""}});
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:0,sent:0});
    expect(fakeReview).toHaveBeenCalledTimes(2);
    expect(await fixture.ledger()).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null});
    expect(getRecordedTransportMessages()).toHaveLength(0);expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(0);

    // Restore exactly the original authorized frozen text, not an editable
    // replacement draft. The old verdict cannot authorize changed bytes.
    await db.sourcingMessage.update({where:{id:fixture.messageId},data:{body:original.body}});
    await db.outboundMessage.update({where:{id:fixture.outboundId},data:{body:original.body}});
    fakeReview.mockResolvedValueOnce({ok:true,data:{decision:"PASS",issue:"NONE",draftExcerpt:""}});
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:1,sent:1});
    expect(fakeReview).toHaveBeenCalledTimes(3);
    await expect(dispatchPendingForEnquiry(fixture.enquiryId,exact)).resolves.toMatchObject({attempted:0,sent:0});
    expect(getRecordedTransportMessages()).toHaveLength(1);expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(1);
    expect(getRecordedTransportMessages()[0].text).toBe(original.body);
    expect(await fixture.ledger()).toMatchObject({status:"SENT",attempts:1,providerMessageId:expect.any(String)});
  });
},90000);
