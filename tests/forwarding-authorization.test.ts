import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { POST as inboundPost } from "../src/app/api/webhooks/inbound-email/route";
import { POST as procurementPost } from "../src/app/api/procurement/email/route";

const RUN = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
const GLOBAL_SECRET = "test-inbound-secret";
const OGS_SECRET = `ogs-forwarding-${RUN}`;

let db: any;
let rawDb: any;
let runWithTenant: any;
let authSupplierId = "";
let authEnquiryId = "";
let authItemId = "";

function inboundRequest(secret: string, slug: string | null, messageId: string) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-inbound-secret": secret };
  if (slug) headers["x-organization-slug"] = slug;
  return new Request("http://localhost:3000/api/webhooks/inbound-email", {
    method: "POST",
    headers,
    body: JSON.stringify({ messageId, from: "buyer@example.com", text: "Need 2 valves." }),
  });
}

function procurementRequest(secret: string, slug: string | null, messageId: string, headerName = "x-inbound-secret") {
  const headers: Record<string, string> = { "content-type": "application/json", [headerName]: secret };
  if (slug) headers["x-organization-slug"] = slug;
  return new Request("http://localhost:3000/api/procurement/email", {
    method: "POST",
    headers,
    body: JSON.stringify({
      messageId,
      direction: "OUTBOUND",
      from: "buyer@mfbmt.local",
      to: "supplier@example.com",
      subject: "RFQ",
      text: "Buyer price: AED 100",
    }),
  });
}

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  const { saveIntegration } = await import("../src/lib/integrations/store");
  await runWithTenant({ organizationId: "org_ogs", source: "test" }, () =>
    saveIntegration({
      key: "EMAIL_FORWARDING" as any,
      status: "CONNECTED",
      secrets: { forwardingSecret: OGS_SECRET },
      markSuccess: true,
    }),
  );

  const supplier = await runWithTenant({ organizationId: "org_ogs", source: "test" }, () =>
    db.supplier.create({
      data: {
        organizationId: "org_ogs",
        name: `Auth Supplier ${RUN}`,
        email: `auth-supplier-${RUN}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
      },
    }),
  );
  authSupplierId = supplier.id;

  const created = await runWithTenant({ organizationId: "org_ogs", source: "test" }, async () => {
    const enquiry = await db.enquiry.create({
      data: {
        organizationId: "org_ogs",
        publicRef: `ENQ-AUTH-${RUN}`,
        channel: "MANUAL",
        rawText: "Auth test",
        customerName: "Auth Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    const item = await db.enquiryItem.create({
      data: {
        organizationId: "org_ogs",
        enquiryId: enquiry.id,
        description: "Auth valve",
        category: "Valves",
        quantity: 2,
        unit: "pcs",
        quantityToSource: 2,
        missingFields: "[]",
        reviewStatus: "CONFIRMED",
      },
    });
    return { enquiryId: enquiry.id, itemId: item.id };
  });
  authEnquiryId = created.enquiryId;
  authItemId = created.itemId;
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId: "org_ogs", source: "test" }, async () => {
    await db.message.deleteMany({ where: { externalMessageId: { contains: RUN } } });
    await db.procurementEmailMessage.deleteMany({ where: { externalMessageId: { contains: RUN } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: authItemId } });
    await db.buyerOffer.deleteMany({ where: { enquiryId: authEnquiryId } });
    await db.enquiry.deleteMany({ where: { id: authEnquiryId } });
    await db.supplier.deleteMany({ where: { id: authSupplierId } });
    const { clearIntegration } = await import("../src/lib/integrations/store");
    await clearIntegration("EMAIL_FORWARDING" as any);
  });
  await rawDb.$disconnect();
});

describe("forwarding credential authorization", () => {
  it("accepts an authorized inbound event in its own workspace", async () => {
    const messageId = `auth-inbound-ok-${RUN}`;
    const response = await inboundPost(inboundRequest(OGS_SECRET, "ogs", messageId));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    const row = await rawDb.message.findFirst({ where: { externalMessageId: messageId } });
    expect(row?.organizationId).toBe("org_ogs");
  });

  it("rejects a workspace mismatch without recording anything", async () => {
    const messageId = `auth-inbound-mismatch-${RUN}`;
    const beforeMessages = await rawDb.message.count({ where: { organizationId: "org_ogs" } });
    const beforeJobs = await rawDb.backgroundJob.count({ where: { organizationId: "org_ogs" } });
    const response = await inboundPost(inboundRequest(OGS_SECRET, "mfbmt", messageId));
    expect(response.status).toBe(422);
    const afterMessages = await rawDb.message.count({ where: { organizationId: "org_ogs" } });
    const afterJobs = await rawDb.backgroundJob.count({ where: { organizationId: "org_ogs" } });
    expect(afterMessages).toBe(beforeMessages);
    expect(afterJobs).toBe(beforeJobs);
    const row = await rawDb.message.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toBeNull();
  });

  it("rejects an invalid credential", async () => {
    const messageId = `auth-inbound-invalid-${RUN}`;
    const response = await inboundPost(inboundRequest("not-a-real-secret", "ogs", messageId));
    expect(response.status).toBe(401);
    const row = await rawDb.message.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toBeNull();
  });

  it("rejects a disabled forwarding connection", async () => {
    const { saveIntegration } = await import("../src/lib/integrations/store");
    await runWithTenant({ organizationId: "org_ogs", source: "test" }, () =>
      saveIntegration({ key: "EMAIL_FORWARDING" as any, status: "DISCONNECTED" }),
    );
    const messageId = `auth-inbound-disabled-${RUN}`;
    const response = await inboundPost(inboundRequest(OGS_SECRET, "ogs", messageId));
    expect(response.status).toBe(403);
    const row = await rawDb.message.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toBeNull();
    // Re-enable for later tests.
    await runWithTenant({ organizationId: "org_ogs", source: "test" }, () =>
      saveIntegration({ key: "EMAIL_FORWARDING" as any, status: "CONNECTED", secrets: { forwardingSecret: OGS_SECRET }, markSuccess: true }),
    );
  });

  it("deduplicates a replayed authorized event", async () => {
    const messageId = `auth-inbound-replay-${RUN}`;
    const first = await inboundPost(inboundRequest(OGS_SECRET, "ogs", messageId));
    const second = await inboundPost(inboundRequest(OGS_SECRET, "ogs", messageId));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.duplicate).toBe(true);
    const count = await rawDb.message.count({ where: { externalMessageId: messageId } });
    expect(count).toBe(1);
  });

  it("binds the global secret to one workspace and rejects a mismatch", async () => {
    const messageId = `auth-inbound-global-mismatch-${RUN}`;
    const response = await inboundPost(inboundRequest(GLOBAL_SECRET, "ogs", messageId));
    expect(response.status).toBe(422);
    const row = await rawDb.message.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toBeNull();
  });

  it("authorizes a procurement capture in its own workspace", async () => {
    const messageId = `auth-procurement-ok-${RUN}`;
    const response = await procurementPost(
      new Request("http://localhost:3000/api/procurement/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-procurement-email-secret": OGS_SECRET,
          "x-organization-slug": "ogs",
        },
        body: JSON.stringify({
          messageId,
          direction: "OUTBOUND",
          from: "buyer@ogs.local",
          to: `auth-supplier-${RUN}@supplier.example`,
          subject: `RFQ ENQ-AUTH-${RUN}`,
          text: "Please quote. Buyer price: AED 100",
          threadId: `auth-thread-${RUN}`,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("SOURCE_ONLY");
    expect(body.supplierQuoteId).toBeUndefined();
    const row = await rawDb.procurementEmailMessage.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toMatchObject({supplierQuoteId:null,supplierReplyId:null,enquiryId:null});
    expect(JSON.parse(row!.evidenceJson)).toMatchObject({commercialAuthority:false,existingNativeDelivery:null});
    expect(row?.organizationId).toBe("org_ogs");
  });

  it("rejects a procurement workspace mismatch without records or outbound messages", async () => {
    const messageId = `auth-procurement-mismatch-${RUN}`;
    const before = await rawDb.procurementEmailMessage.count({ where: { organizationId: "org_ogs" } });
    const beforeOutbound = await rawDb.outboundMessage.count({ where: { organizationId: "org_ogs" } });
    const response = await procurementPost(procurementRequest(OGS_SECRET, "mfbmt", messageId, "x-procurement-email-secret"));
    expect(response.status).toBe(422);
    const after = await rawDb.procurementEmailMessage.count({ where: { organizationId: "org_ogs" } });
    const afterOutbound = await rawDb.outboundMessage.count({ where: { organizationId: "org_ogs" } });
    expect(after).toBe(before);
    expect(afterOutbound).toBe(beforeOutbound);
    const row = await rawDb.procurementEmailMessage.findFirst({ where: { externalMessageId: messageId } });
    expect(row).toBeNull();
  });
});
