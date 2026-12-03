import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";
import { withConfirmedFields } from "../src/lib/fasteners/requirements";
import { ensureSourcingApproval, decideApproval } from "../src/lib/workflow/approvals";

const ROD =
  "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH EG Finish";

async function makeRodItem() {
  const enquiry = await db.enquiry.create({
    data: {
      publicRef: `TEST-ROD-${Date.now()}`,
      channel: "MANUAL",
      rawText: ROD,
      status: "READY",
    },
  });
  const spec = parseFastenerSpec({ description: ROD });
  const item = await db.enquiryItem.create({
    data: {
      enquiryId: enquiry.id,
      description: ROD,
      category: "Industrial Fasteners",
      quantity: 1600,
      quantityToSource: 1600,
      unit: "pcs",
      missingFields: JSON.stringify(["Material", "Property class"]),
      reviewStatus: "NEEDS_CLARIFICATION",
      fastenerSpecJson: JSON.stringify(spec),
      fastenerType: spec.type,
      diameter: spec.diameter,
      threadSeries: spec.threadSeries,
      lengthMm: spec.lengthMm,
      finish: spec.finish,
    },
  });
  const offer = await db.supplierOffer.create({
    data: {
      enquiryItemId: item.id,
      supplierName: "Rod Supplier",
      productTitle: "M8 threaded rod 3 m zinc plated",
      matchStatus: "EXACT",
      unitPrice: 4,
      currency: "AED",
      shippingCost: 30,
      status: "PRICE_CONFIRMED",
      verificationStatus: "VERIFIED",
      isEligible: true,
      landedCostJson: JSON.stringify({ evaluation: { rank: 1, eligible: true, blockers: [], reasons: ["Matches"] } }),
    },
  });
  return { item, offer, spec };
}

beforeEach(async () => {
  await db.supplierOffer.deleteMany();
  await db.approval.deleteMany();
  await db.enquiryItem.deleteMany();
  await db.enquiry.deleteMany();
  await db.auditLog.deleteMany();
});

describe("purchase blocking on unresolved fastener details", () => {
  it("permits quoting but refuses the purchase commitment until material and class are confirmed", async () => {
    const { item, offer } = await makeRodItem();
    const user =
      (await db.user.findFirst({ where: { email: "rod-approver@mfbmt.local" } })) ??
      (await db.user.create({
        data: { email: "rod-approver@mfbmt.local", name: "Rod Approver", passwordHash: "x", role: "OWNER" },
      }));

    const approvalId = await ensureSourcingApproval(item.id);
    expect(approvalId).toBeTruthy();

    const blocked = await decideApproval({
      approvalId: approvalId!,
      decision: "APPROVED",
      userId: user.id,
      actorLabel: user.name,
      selectedOfferId: offer.id,
    });
    expect(blocked.ok).toBe(false);
    expect("error" in blocked ? blocked.error : "").toMatch(/material|property class/i);

    const stored = await db.enquiryItem.findUnique({ where: { id: item.id } });
    expect(stored?.approvedOfferId).toBeNull();
    expect(stored?.sourcingStatus).not.toBe("APPROVED");

    const spec = parseFastenerSpec({ description: ROD });
    const confirmed = withConfirmedFields({
      spec,
      fields: { material: "MS", propertyClass: "4.8" },
      actor: { id: user.id, name: user.name },
      source: "CUSTOMER",
    });
    await db.enquiryItem.update({
      where: { id: item.id },
      data: {
        fastenerSpecJson: JSON.stringify(confirmed),
        material: confirmed.material,
        propertyClass: confirmed.propertyClass,
        missingFields: "[]",
      },
    });

    const approved = await decideApproval({
      approvalId: approvalId!,
      decision: "APPROVED",
      userId: user.id,
      actorLabel: user.name,
      selectedOfferId: offer.id,
    });
    expect(approved.ok).toBe(true);
    const after = await db.enquiryItem.findUnique({ where: { id: item.id } });
    expect(after?.approvedOfferId).toBe(offer.id);
  });
});
