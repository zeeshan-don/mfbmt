import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { dispatchPendingForEnquiry, retryFailedSafeMessage } from "../src/lib/unattended/planning";
import {nativeFrozenRfqFixture} from "./fixtures/nativeRfqDraft";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

const transport = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/unattended/transport", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/transport")>(),
  deliverThroughTransport: transport,
}));

const quota = "Outlook: Daily Message / Recipient limit exceeded (RefuseQuota)";

it("holds a definite daily quota rejection until an explicit retry and never replays provider acceptance", async () => {
  assertIsolatedTestEnvironment();
  transport.mockReset()
    .mockResolvedValueOnce({outcome:"FAILED_SAFE",error:"Generic throttling",retryAfterMs:60_000})
    .mockResolvedValueOnce({outcome:"FAILED_SAFE",error:quota});
  const org = await rawDb.organization.create({ data: {
    slug: "outlook-quota-" + randomUUID(), name: "Synthetic quota check",
    country:"AE", timezone:"Asia/Dubai", defaultCurrency:"AED", status:"ACTIVE",
  } });
  await runWithTenant({organizationId:org.id,source:"test"}, async () => {
    const fixture=await nativeFrozenRfqFixture(org.id);
    const enquiry={id:fixture.enquiryId},outboundId=fixture.outboundId,messageId=fixture.messageId;
    const ledger = () => rawDb.outboundMessage.findUniqueOrThrow({where:{id:outboundId}});
    const beforeThrottle = Date.now();
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:1,sent:0,failedSafe:1});
    expect((await ledger()).nextAttemptAt?.getTime()).toBeGreaterThan(beforeThrottle + 55_000);
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:0,sent:0});
    expect(transport).toHaveBeenCalledTimes(1);

    // Simulate the transient throttle's due time arriving without sleeping.
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{nextAttemptAt:new Date(0)}});
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:1,sent:0,failedSafe:1});
    await expect(ledger()).resolves.toMatchObject({status:"FAILED_SAFE",attempts:2,nextAttemptAt:null});
    await expect(enquiryRfqSendAttention(org.id,enquiry.id)).resolves.toContainEqual({
      status:"OUTLOOK_DAILY_QUOTA",lineNumbers:[1,2],
    });
    // Prove the atomic ledger guard also protects older rows whose copied
    // message error was absent even though the ledger recorded the limit.
    await db.sourcingMessage.update({where:{id:messageId},data:{error:null}});
    await rawDb.outboundMessage.update({where:{id:outboundId},data:{nextAttemptAt:new Date(0)}});
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:0,sent:0});
    expect(transport).toHaveBeenCalledTimes(2);
    await expect(ledger()).resolves.toMatchObject({status:"FAILED_SAFE",attempts:2});

    transport.mockResolvedValueOnce({outcome:"SENT",providerMessageId:"synthetic-provider-accepted"});
    await expect(retryFailedSafeMessage({messageId,actorLabel:"Synthetic owner",actorId:fixture.ownerId})).resolves.toEqual({requeued:true});
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:1,sent:1});
    await expect(dispatchPendingForEnquiry(enquiry.id,{exactRfqMessageIds:[messageId]})).resolves.toMatchObject({attempted:0,sent:0});
    await expect(ledger()).resolves.toMatchObject({status:"SENT",attempts:3,providerMessageId:"synthetic-provider-accepted"});
    expect(transport).toHaveBeenCalledTimes(3);
  });
});
