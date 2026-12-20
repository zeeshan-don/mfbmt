import { missingPublicCapability } from "../src/lib/unattended/publicCapability";
import { describe, expect, it } from "vitest";
import { hasOfficialOutreachContact, shortlistOutreach, type OutreachCandidate } from "../src/lib/unattended/outreachShortlist";

function vendor(id: string, extra: Partial<OutreachCandidate> = {}): OutreachCandidate {
  return {
    supplierId: id, email: "sales@" + id + ".example", specificCapability: false, confirmedSpecCount: 0,
    ownedCatalog: true, officialSite: false, verifiedIdentity: false, respondedToComparableRfq: false,
    relevanceScore: 0.6, ...extra,
  };
}

describe("Argus automatic RFQ shortlist", () => {
  it("does not treat an incidental bare digit as nominal size or a generic catalogue as NACE proof", () => {
    const request={description:"Gate valve, API 600, NACE",material:"SS316",size:"2",standard:"API 600"};
    expect(missingPublicCapability(request,{},"Gate valve, API 600, stainless steel 316; models 1 and 2.")).toMatch(/nominal size.*NACE/i);
    expect(missingPublicCapability(request,{size:"2 in"},"2 inch gate valve SS316 API 600 NACE MR0175")).toBeNull();
  });

  it("requires an exact source product for an M-size fastener when the page has no parsed size field", () => {
    const request = { description:"Bright zinc threaded rod M18 1 m", size:"M18" };
    expect(missingPublicCapability(request, {}, "Bright zinc threaded rod M18 1 m")).toBeNull();
    expect(missingPublicCapability({...request, grade:"8.8"}, {}, request.description)).toMatch(/grade/i);
    expect(missingPublicCapability(request, {}, "Threaded rod, model M18")).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Bright zinc threaded rod M180 1 m")).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, request.description + " and M20")).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Not available: "+request.description)).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Protective sleeve suitable for "+request.description)).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Accessory for "+request.description)).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Spare parts for "+request.description)).toMatch(/nominal size/i);
    expect(missingPublicCapability(request, {}, "Bright zinc threaded rod 1 m\nSize M18 on another item")).toMatch(/nominal size/i);
    const other={description:"Industrial proximity sensor M18",size:"M18"};
    expect(missingPublicCapability(other, {}, other.description)).toMatch(/nominal size/i);
  });

  it("takes the three best-qualified bidders even when candidates arrive weakest first", () => {
    const candidates = [
      vendor("generic", { relevanceScore: 1 }),
      vendor("strong-contact", { officialSite: true, verifiedIdentity: true }),
      vendor("history", { confirmedSpecCount: 2, respondedToComparableRfq: true }),
      vendor("exact", { confirmedSpecCount: 3 }),
      vendor("compound", { specificCapability: true, confirmedSpecCount: 1 }),
    ];
    const expected = ["compound", "exact", "history"];
    expect(shortlistOutreach(candidates, []).map((x) => x.supplierId)).toEqual(expected);
    expect(shortlistOutreach([...candidates].reverse(), []).map((x) => x.supplierId)).toEqual(expected);
    expect(shortlistOutreach(candidates, [], 1).map((x) => x.supplierId)).toEqual(["compound"]);
    expect(shortlistOutreach(candidates, [], 100)).toHaveLength(3);
  });

  it("does not rotate reserved slots, retry a removed line, or replace the original supplier via an alias", () => {
    const previous = vendor("previous");
    const old = vendor("past-supplier");
    const alias = vendor("alias", { email: previous.email, specificCapability: true });
    const candidates = [alias, old, previous, vendor("new-a"), vendor("new-b")];
    const choose = () => shortlistOutreach(candidates, [
      { supplierId: previous.supplierId, email: previous.email, active: true },
      { supplierId: old.supplierId, email: old.email, active: false },
    ]);
    expect(choose().map((x) => x.supplierId).sort()).toEqual(["new-a", "previous"]);
    expect(shortlistOutreach(candidates, [
      { supplierId: "missing", email: "old@missing.example", active: true },
      { supplierId: previous.supplierId, email: previous.email, active: true },
      { supplierId: old.supplierId, email: old.email, active: false },
    ])).toEqual([previous]);
    expect(shortlistOutreach([alias, previous], [])).toEqual([alias]);
  });

  it("accepts first-party public email proof, not review-only publication, directories, or an unchecked address", () => {
    const entry = {
      supplierWebsite: "https://www.vendor.example",
      supplierDomain: null,
      email: "sales@vendor.example",
      capabilityUrl: "https://vendor.example/products/gate-valves",
      contact: {
        sourceUrl: "https://vendor.example/products/gate-valves",
        verificationStatus: "VERIFIED_PUBLIC_EMAIL",
        contactCheckStatus: "CHECKED",
        officialContactUrl: "https://www.vendor.example/contact",
        hasPublicEmail: true,
        verifiedEmail: "sales@vendor.example",
        pages: [{status:"PUBLIC_PAGE",sourceUrl:"https://www.vendor.example/contact",emails:["sales@vendor.example"]}],
      },
    };
    expect(hasOfficialOutreachContact(entry)).toBe(true);
    expect(hasOfficialOutreachContact({ ...entry, email: "purchasing@vendor.example" })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, contact: {...entry.contact,pages:[]} })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, contact: {...entry.contact,pages:[{status:"PUBLIC_PAGE",sourceUrl:"https://vendor.example/contact",emails:["info@vendor.example"]}]} })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, contact: { ...entry.contact, hasPublicEmail: false } })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, contact: { ...entry.contact, contactCheckStatus: "NOT_CHECKED" } })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, email: "sales@impostor-vendor.example" })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, capabilityUrl: "https://directory.example/listing/vendor" })).toBe(false);
    expect(hasOfficialOutreachContact({ ...entry, contact: { ...entry.contact, officialContactUrl: "https://vendor.example@directory.example" } })).toBe(false);
  });
});
