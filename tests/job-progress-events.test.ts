import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { rawDb } from "../src/lib/db-base";
import { runWithTenant } from "../src/lib/tenant";
import { listProgressEvents, recordProgress, recentProgressForEnquiry } from "../src/lib/workflow/progress";

const ORG = "org_mfbmt";

// Progress is written by several tenants, so the fixture must be cleared
// unscoped; a tenant-scoped delete would leave the other organization's rows.
beforeEach(async () => {
  await rawDb.jobProgressEvent.deleteMany();
});

afterAll(async () => {
  await rawDb.jobProgressEvent.deleteMany();
  await db.$disconnect();
});

describe("durable progress events", () => {
  it("orders events monotonically and resumes after a cursor", async () => {
    const enquiryId = "enq-progress-1";
    await recordProgress({ state: "RECEIVED", message: "Enquiry received", enquiryId });
    await recordProgress({ state: "EXTRACTING", message: "Reading the documents", enquiryId });
    await recordProgress({ state: "SOURCING", message: "Searching suppliers", enquiryId });

    const all = await listProgressEvents({ organizationId: ORG, enquiryId });
    expect(all).toHaveLength(3);
    expect(all.map((event) => event.state)).toEqual(["RECEIVED", "EXTRACTING", "SOURCING"]);
    expect(BigInt(all[1].id) > BigInt(all[0].id)).toBe(true);

    // A reconnecting browser replays only what it missed.
    const missed = await listProgressEvents({ organizationId: ORG, enquiryId, after: all[1].id });
    expect(missed.map((event) => event.message)).toEqual(["Searching suppliers"]);
  });

  it("survives a duplicate cursor and never returns the same event twice", async () => {
    const enquiryId = "enq-progress-2";
    const first = await (async () => {
      await recordProgress({ state: "RECEIVED", message: "One", enquiryId });
      return listProgressEvents({ organizationId: ORG, enquiryId });
    })();
    const cursor = first[0].id;
    await recordProgress({ state: "DONE", message: "Two", enquiryId });

    const afterFirst = await listProgressEvents({ organizationId: ORG, enquiryId, after: cursor });
    const repeated = await listProgressEvents({ organizationId: ORG, enquiryId, after: cursor });
    expect(afterFirst.map((event) => event.message)).toEqual(["Two"]);
    expect(repeated.map((event) => event.id)).toEqual(afterFirst.map((event) => event.id));
  });

  it("keeps progress inside the owning tenant", async () => {
    await recordProgress({ state: "RECEIVED", message: "MFBMT progress", enquiryId: "enq-tenant" });
    const ogs = await runWithTenant({ organizationId: "org_ogs", source: "test" }, async () => {
      await recordProgress({ state: "RECEIVED", message: "OGS progress", enquiryId: "enq-tenant" });
      // The repository guard scopes reads to the active tenant, so this call can
      // only ever return the OGS row even though both enquiries share an id.
      return listProgressEvents({ organizationId: "org_ogs", enquiryId: "enq-tenant" });
    });

    const mfbmt = await listProgressEvents({ organizationId: ORG, enquiryId: "enq-tenant" });
    expect(mfbmt.map((event) => event.message)).toEqual(["MFBMT progress"]);
    expect(ogs.map((event) => event.message)).toEqual(["OGS progress"]);
  });

  it("returns the newest events for the enquiry in display order", async () => {
    const enquiryId = "enq-progress-3";
    for (let index = 0; index < 20; index += 1) {
      await recordProgress({ state: "SOURCING", message: `Step ${index}`, enquiryId });
    }
    const recent = await recentProgressForEnquiry(ORG, enquiryId, 5);
    expect(recent.map((event) => event.message)).toEqual([
      "Step 15",
      "Step 16",
      "Step 17",
      "Step 18",
      "Step 19",
    ]);
  });

  it("ignores an invalid cursor instead of failing the stream", async () => {
    await recordProgress({ state: "RECEIVED", message: "One", enquiryId: "enq-progress-4" });
    const events = await listProgressEvents({ organizationId: ORG, enquiryId: "enq-progress-4", after: "nope" });
    expect(events).toHaveLength(1);
  });
});
