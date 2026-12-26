import { afterEach, describe, expect, it, vi } from "vitest";

const fakeDb = vi.hoisted(() => ({
  supplier: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  supplierContact: { findFirst: vi.fn(), create: vi.fn() },
}));
vi.mock("../src/lib/db", () => ({ db: fakeDb }));

import { buildSearchQueries, buildUnattendedSearchQueries, compoundDimensionEvidence, compoundFittingFamilyEvidence, compareSupplierSpecificationRoles, compareA352GradeEvidence, a333Grade, a333GradeEvidence, a333PipeNominalSizeMatches, a350Grade, a350GradeEvidence, jsFlangeModifierNeedsConfirmation, flangeNominalSizeEvidence, gateValveNominalSizeMatches, conflictingFlangeEvidence, supplierCatalogueSupportsReview, normalizeIndustrialSearchEvidence } from "../src/lib/sourcing/queries";
import { extractPublicContacts, normalizeSupplierEmail } from "../src/lib/sourcing/contacts";
import { matchSupplierListing, selectSupplierEvidenceTargets } from "../src/lib/sourcing/engine";
import { enrichCandidatesWithPublicContacts } from "../src/lib/sourcing/adapters/web";
import { setPublicPageFetcherForTests } from "../src/lib/sourcing/pages";
import * as sharedWork from "../src/lib/sourcing/sharedWork";
import type { SourcingCandidate } from "../src/lib/sourcing/types";
import { upsertProspectFromCandidate } from "../src/lib/suppliers/prospects";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";

const description = "M10 × 30 mm stainless steel hex bolts";
const spec = parseFastenerSpec({ description });
const request = { description, fastenerSpec: spec, category: "Industrial Fasteners" };
function listing(title: string, sourceUrl = "https://parts.example/products/bolts", snippet = ""): SourcingCandidate {
  return { adapter: "PUBLIC_WEB", title, sourceUrl, snippet, supplierName: new URL(sourceUrl).hostname, retrievedAt: new Date() };
}

afterEach(() => {
  setPublicPageFetcherForTests(null);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("quick supplier evidence", () => {
  it.each([
    "M10 x 30 A2 stainless steel eye bolts",
    "M10 x 30 stainless steel carriage bolts",
    "M10 x 30 stainless steel cup head bolts",
    "M10 x 30 stainless steel flanged hex head bolts",
    "M10 x 30 stainless steel hex flange bolt",
  ])("rejects the conflicting head style in %s", (title) => {
    const candidate = listing(title);
    candidate.evidence = { aiComparison: { recommended: true, confidence: 1 } };
    const match = matchSupplierListing(request, candidate);
    expect(match.status).toBe("NO_MATCH");
    expect(match.mismatches).toEqual([expect.stringMatching(/Bolt head style differs/)]);
  });

  it("keeps plain compatible products and distinct relevant sites ahead of duplicate and unrelated hits", () => {
    const exact = listing("M10 x 30 mm stainless steel hex bolts", "https://first.example/plain");
    const second = listing("Stainless steel fasteners supplier in local market", "https://second.example/fasteners", "Stainless steel hex bolts from this manufacturer");
    expect(matchSupplierListing(request, exact).status).not.toBe("NO_MATCH");
    expect(selectSupplierEvidenceTargets([
      listing("M10 x 30 stainless steel eye bolts", "https://offtopic.example/item"),
      listing("Hex Bolt Size Guide", "https://magazine.example/guide"),
      listing("Stainless steel hex bolts M10 x 30", "https://www.amazon.co.uk/product/1"),
      exact, ...Array.from({ length: 7 }, (_, index) => listing(exact.title, "https://www.first.example/other/" + index)),
      second,
    ], request, "local market")).toEqual(expect.arrayContaining([exact, second]));
    expect(selectSupplierEvidenceTargets([exact, second, listing(exact.title, "https://www.first.example/duplicate")], request, "local market")).toHaveLength(2);
  });

  it("uses capped exact and local stockist discovery queries, without claiming stock", () => {
    const queries = buildSearchQueries({ description, fastenerSpec: spec, location: "Test Region" }, 3);
    expect(queries).toHaveLength(3);
    expect(queries[0]).toContain("M10 × 30");
    expect(queries[1]).toMatch(/M10.*30.*supplier Test Region/i);
    expect(queries[2]).toMatch(/stainless steel hex bolt supplier stockist Test Region/i);
  });

  it("normalizes abbreviated flange enquiries for unattended supplier lookup", () => {
    const request = {
      description: "BLD FLG, CL 150, RF, ASME B16.5/SAMSS-011, A350-GR.LF2 CL1",
      size: "3",
      grade: "A350-GR.LF2CL1",
      pressureRating: "CLASS150",
      standard: "ASME B16.5",
      location: "UAE",
    };
    const queries = buildUnattendedSearchQueries(request, 3);
    expect(queries).toEqual([
      "3 inch A350 LF2 Class 1 blind flange Class 150 raised face ASME B16.5 supplier UAE",
      "A350 LF2 Class 1 blind flange ASME B16.5 supplier stockist catalogue UAE",
      expect.stringContaining("SAMSS-011"),
    ]);
    expect(buildUnattendedSearchQueries(request, 1)).toEqual(queries.slice(0, 1));
  });

  it("matches a spelled-out flange family without overlooking explicit spec conflicts", () => {
    const line = "BLD FLG, CL 150, RF, ASME B16.5/SAMSS-011, A350-GR.LF2 CL1";
    const supplier = "ASTM A350 LF2 Class 1 blind flange, 3 inch, Class 150, raised face, ASME B16.5";
    expect(normalizeIndustrialSearchEvidence(line)).toMatch(/blind flange.*class 150.*raised face.*A350 LF2 class 1/i);
    expect(conflictingFlangeEvidence(line, supplier)).toBeNull();
    expect(conflictingFlangeEvidence(line, supplier.replace("blind flange", "weld neck flange"))).toMatch(/type/);
    expect(conflictingFlangeEvidence(line, supplier.replace("Class 150", "Class 300"))).toMatch(/pressure class/);
    expect(conflictingFlangeEvidence(line, supplier.replace("raised face", "RTJ"))).toMatch(/facing/);
  });

  it.each([
    ["SOCKOLET A105 CL3000", "24", "1.5", /24 inch x 1.5.*sockolet/],
    ["WELDOLET A105", "24", "3", /24 inch x 3.*weldolet/],
    ["RED TEE A234 WPB", "6", "3", /6 inch x 3.*reducing tee/],
    ["GATE VLV API 600", "4", null, /4 inch.*gate valve/],
  ])("keeps both sizes and expands the family for %s", (description, size, secondarySize, expected) => {
    const result = buildUnattendedSearchQueries({ description, size, secondarySize, location: "UAE" });
    expect(result[0]).toMatch(expected);
    if (secondarySize) expect(result[1]).not.toMatch(/\d\s+x\s+\d/);
    expect(result).toHaveLength(2);
  });

  it("requires the ordered run and branch sizes before automatic sourcing", () => {
    expect(compoundDimensionEvidence("24", "1.5", 'Sockolet 24" × 1-1/2"')).toBe("MATCH");
    expect(compoundDimensionEvidence("24", "1.5", "sockolet 1.5 x 24")).toBe("MISMATCH");
    expect(compoundDimensionEvidence("24", "1.5", "Sockolet 24 in x 2 in")).toBe("MISMATCH");
    expect(compoundDimensionEvidence("24", "1.5", "Sockolet available in many sizes")).toBe("UNCONFIRMED");
    expect(compoundFittingFamilyEvidence("Sockolet 24 x 1.5", "Socket weld outlet 24 x 1.5")).toBe("MATCH");
    expect(compoundFittingFamilyEvidence("Sockolet 24 x 1.5", "Weldolet 24 x 1.5")).toBe("MISMATCH");
    expect(compoundDimensionEvidence("6", "3", "reducing tee 6 x 4, 6 x 3")).toBe("MATCH");
  });

  it.each([
    ["A420", "ASME B16.9", "ASTM A420", "A420 WPL6 reducing tee 6 x 3 ASME B16.9"],
    ["A350", "MSS SP-97", "ASTM A350", "A350 LF2 sockolet 24 x 1.5 MSS SP-97"],
  ])("keeps compatible %s listings despite material standard misclassification", (material, standard, parsedStandard, text) => {
    expect(compareSupplierSpecificationRoles({ material, standard }, { material: "Carbon Steel", standard: parsedStandard }, text))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: false, materialMismatch: false, compatibleMaterialFamily: true, materialEvidenceConfirmed: true });
    expect(compareSupplierSpecificationRoles({ material, standard }, { material: "Carbon Steel", standard: parsedStandard }, "carbon steel catalogue"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: true, materialMismatch: false });
  });

  it("rejects real conflicts and does not use an incidental alternative standard", () => {
    const requested = { material: "A420", standard: "ASME B16.9" };
    const wrong = { material: "A350", standard: "ASME B16.11" };
    expect(compareSupplierSpecificationRoles(requested, wrong, "sockolet A350 ASME B16.11"))
      .toMatchObject({ standardMismatch: true, materialMismatch: true });
    expect(compareSupplierSpecificationRoles(requested, { material: "Carbon Steel", standard: "ASME B16.11" }, "ASME B16.9 reducing tees; ASME B16.11 forged fittings"))
      .toMatchObject({ standardMismatch: false, dimensionUnconfirmed: true, materialEvidenceConfirmed: false });
    expect(compareSupplierSpecificationRoles({ material: "A182", standard: "ASME B16.5" }, { material: "Carbon Steel", standard: "ASME B16.5" }))
      .toMatchObject({ compatibleMaterialFamily: false });
    expect(compareSupplierSpecificationRoles(requested, { material: "Carbon Steel", standard: "ASTM A350" }, "Catalogues A420 and A350 fittings"))
      .toMatchObject({ materialMismatch: false, materialUnconfirmed: true });
  });

  it("uses lower-constraint stockist language while retaining exact dimensions in the focused search", () => {
    const queries = buildUnattendedSearchQueries({ description: "SOCKOLET CL3000", material: "A350", size: "24", secondarySize: "1.5", standard: "MSS SP-97", location: "UAE" });
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatch(/24 inch x 1.5.*MSS SP-97/);
    expect(queries[1]).toMatch(/A350 socket weld outlet sockolet.*UAE/);
    expect(queries[1]).not.toMatch(/24 inch|MSS SP-97/);
  });

  it("retains specific catalogue capability without treating it as an exact or contactable offer", () => {
    const item = { description: "SOCKOLET CL3000", material: "A350", standard: "MSS SP-97" };
    expect(supplierCatalogueSupportsReview(item, "Stockist for socket weld outlet forged ASTM A350 LF2")).toBe(true);
    expect(supplierCatalogueSupportsReview(item, "Buy many types of Sockolets, please call")).toBe(false);
    expect(supplierCatalogueSupportsReview(item, "Weldolets and pipe fittings ASTM A350 LF2")).toBe(false);
    expect(supplierCatalogueSupportsReview({ description: "PIPE BE A333 GR 6 SMLS", material: "A333" }, "ASTM A333 Gr.6 seamless pipe catalogue")).toBe(true);
  });

  it("recovers glued A352LCB API 600 gate valve specs without loosening exact guards", () => {
    const item = { description: "VLV-GATE CL 150 API600 A352LCB", material: "A352LCB", standard: "API600", size: "3" };
    const offer = "3 Inch cast gate valve ASTM A352 LCB API 600 Class 150";
    expect(buildUnattendedSearchQueries(item)[0]).toMatch(/3 inch A352 LCB gate valve/i);
    expect(supplierCatalogueSupportsReview(item, offer)).toBe(true);
    expect(compareSupplierSpecificationRoles(item, { material: "Carbon Steel", standard: "API 600" }, offer))
      .toMatchObject({ compatibleMaterialFamily: true, materialEvidenceConfirmed: true });
    expect(gateValveNominalSizeMatches(item.description, "3", "3 Inch")).toBe(true);
    expect(gateValveNominalSizeMatches(item.description, "3", "4 Inch")).toBe(false);
    expect(gateValveNominalSizeMatches("unknown item", "3", "3 Inch")).toBe(false);
    expect(compareA352GradeEvidence("LCB", "Carbon Steel", null, offer)).toBe("MATCH");
    expect(compareA352GradeEvidence("LCB", "A352LCC", null, "A352 LCC Gate Valve")).toBe("MISMATCH");
    expect(compareA352GradeEvidence("LC1", "A352", null, "A352 gate valve catalog")).toBe("UNCONFIRMED");
  });

  it("matches ASTM A333 pipe nominal inch sizes and grade shorthand only in context", () => {
    const title = "6 inch ASTM A333 Gr.6 seamless pipe ASME B36.10M";
    expect(a333Grade("A333-6")).toBe(6);
    expect(a333Grade("Gr.6")).toBeNull();
    expect(a333GradeEvidence(6, "Carbon Steel", "Gr.6", "ASTM A333", title)).toBe("MATCH");
    expect(a333GradeEvidence(6, "Carbon Steel", "Gr.3", "ASTM A333", title.replace("Gr.6", "Gr.3"))).toBe("MISMATCH");
    expect(a333GradeEvidence(6, "Carbon Steel", "Gr.6", "ASTM A106", "ASTM A106 grade 6 pipe")).toBe("UNCONFIRMED");
    expect(a333PipeNominalSizeMatches("PIPE ASTM A333-6", "A333", "6", "6 inch", "ASME B36.10M")).toBe(true);
    expect(a333PipeNominalSizeMatches("PIPE ASTM A333-6", "A333", "6", "4 inch", "ASME B36.10M")).toBe(false);
    expect(a333PipeNominalSizeMatches("PIPE ASTM A333-6", "A333", "6", "152.4 mm", "ASME B36.10M")).toBe(false);
    expect(a333PipeNominalSizeMatches("PIPE ASTM A333-6", "A333", "6", "6 inch")).toBe(false);
    expect(a333PipeNominalSizeMatches("PIPE ASTM A106", "A106", "6", "6 inch")).toBe(false);
  });

  it("recognizes exact LF2 Class 1 flanges while preserving wrong or ambiguous cases", () => {
    const wanted = "BLD FLG, CL 150, RF, ASME B16.5/SAMSS-011, A350-GR.LF2 CL1";
    const source = "Manufacturer catalogue: ASTM A350 LF2 Class 1, ASME B16.5 Class 150 3 inch raised face blind flange";
    expect(a350Grade("A350-GR.LF2CL1")).toBe("LF2 CL1");
    expect(a350Grade("LF2 Class 1")).toBeNull();
    expect(a350GradeEvidence("LF2 CL1", "Carbon Steel", "LF2 Class 1", null, source)).toBe("MATCH");
    expect(a350GradeEvidence("LF2 CL1", "Carbon Steel", null, null, source.replace("LF2 Class 1", "LF2 Class 2"))).toBe("MISMATCH");
    expect(a350GradeEvidence("LF2 CL1", "Carbon Steel", null, null, source.replace("LF2 Class 1", "LF3 Class 1"))).toBe("MISMATCH");
    expect(a350GradeEvidence("LF2 CL1", "Carbon Steel", null, null, source.replace("LF2 Class 1", "LF2"))).toBe("UNCONFIRMED");
    expect(a350GradeEvidence("LF2 CL1", "Carbon Steel", "LF2 Class 1", null, source + " and ASTM A350 LF2 Class 2")).toBe("UNCONFIRMED");
    expect(flangeNominalSizeEvidence(wanted, "3", "3 inch", source)).toBe("EXACT");
    expect(flangeNominalSizeEvidence(wanted, "3", "4 inch", source.replace("3 inch", "4 inch"))).toBe("MISMATCH");
    expect(flangeNominalSizeEvidence(wanted, "3", "2 inch", source.replace("3 inch", "2 to 4 inches"))).toBe("RANGE");
    expect(conflictingFlangeEvidence(wanted, source.replace("raised face", "RTJ"))).toMatch(/facing/);
    expect(conflictingFlangeEvidence(wanted, source.replace("Class 150", "Class 300"))).toMatch(/pressure class/);
  });

  it("holds explicit JS flange requirements for review without inferring a meaning", () => {
    const requested = "JS FLG WN RF 4 inch A350 LF2 ASME B16.5 / SAMSS-011/JS";
    const ordinary = "Weld neck flange 4 inch RF ASTM A350 LF2 ASME B16.5";
    expect(jsFlangeModifierNeedsConfirmation(requested, ordinary)).toBe(true);
    expect(jsFlangeModifierNeedsConfirmation(requested, ordinary + " with jackscrews")).toBe(true);
    expect(jsFlangeModifierNeedsConfirmation(requested, "JS file supports the catalogue: " + ordinary)).toBe(true);
    expect(jsFlangeModifierNeedsConfirmation(requested, "JS weld neck flange 4 inch RF A350 LF2")).toBe(false);
    expect(jsFlangeModifierNeedsConfirmation(requested, ordinary + " SAMSS-011/JS")).toBe(false);
    expect(jsFlangeModifierNeedsConfirmation(ordinary, ordinary)).toBe(false);
  });

  it("rejects cached success from a cross-domain product redirect", async () => {
    const candidate = listing("M10 x 30 mm stainless steel hex bolts");
    candidate.evidence = { publicContacts: { emails: ["unconfirmed@thirdparty.example"] } };
    vi.spyOn(sharedWork, "reuseSourcingWork").mockResolvedValue({
      reused: true,
      value: {
        page: {ok:true,status:"OK",finalUrl:"https://thirdparty.example/product",text:"other@thirdparty.example",html:"",links:[]},
        observedAt: new Date().toISOString(),
      },
    });
    await enrichCandidatesWithPublicContacts([candidate],{request:{description:request.description,category:request.category,quantity:1,unit:"PCS"},fetchPages:true});
    expect(candidate.evidence?.contactProvenance).toEqual([]);
    expect(candidate.evidence?.publicContacts).toMatchObject({emails:[]});
    expect(candidate.unitPrice).toBeUndefined();
  });

  it("extracts business email from the actual same-domain page and ignores external links and redirected contact pages", async () => {
    const candidate = listing("M10 x 30 mm stainless steel hex bolts");
    const site = "https://parts.example";
    const visited: string[] = [];
    setPublicPageFetcherForTests(async (url) => {
      visited.push(url);
      if (url === candidate.sourceUrl) return {
        ok: true, status: "OK", finalUrl: url, text: candidate.title, html: "",
        links: ["https://thirdparty.example/contact", site + "/contact", site + "/about"],
      };
      if (url === site + "/contact") return {
        ok: true, status: "OK", finalUrl: "https://thirdparty.example/outside",
        text: "outside@thirdparty.example", html: "", links: [],
      };
      if (url === site + "/about") return {
        ok: true, status: "OK", finalUrl: url, text: "sales@parts.example",
        html: '<a href="mailto:sales@parts.example">Enquiries</a>', links: [],
      };
      throw new Error("Unexpected provider request");
    });
    await enrichCandidatesWithPublicContacts([candidate],{request:{description:request.description,category:request.category,quantity:1,unit:"PCS"},fetchPages:true,forceLiveSearch:true});
    expect(visited).toEqual([candidate.sourceUrl, site + "/contact", site + "/about"]);
    expect(candidate.evidence?.publicContacts).toMatchObject({
      emails: ["sales@parts.example"],
      emailSourceUrls: { "sales@parts.example": site + "/about" },
    });
  });
});

describe("prospect contact protection", () => {
  it("normalizes the live site shapes and excludes bogus recipients before saving a primary or its evidence", async () => {
    const raw = "mailto:sales@mfindllc.com?subject=RFQ";
    const actual = "sales@mfindllc.com";
    const page = "https://mfindllc.com/product";
    const contact = "https://mfindllc.com/contact";
    const badLink = "mailto:someone@another.test,third@another.test?bcc=extra@another.test";
    const found = extractPublicContacts(
      "you@company.com " + actual + ". Contact " + raw,
      page,
      [raw, badLink, "mailto:" + actual + "?subject=Question&cc=hidden@another.test"],
      '<script type="application/ld+json">{"email":"' + raw + '"}</script>',
    );
    expect(found.emails).toEqual([actual]);
    expect(normalizeSupplierEmail("MAILTO:Sales%40mfindllc.com?subject=Price")).toBe(actual);
    expect(normalizeSupplierEmail("mailto:sales%40mfindllc.com%0A")).toBeNull();
    expect(normalizeSupplierEmail("mailto:a@parts.example,b@parts.example")).toBeNull();
    expect(normalizeSupplierEmail("sales@mfindllc.com?subject=RFQ")).toBeNull();
    expect(normalizeSupplierEmail("someone@example.com")).toBeNull();
    expect(normalizeSupplierEmail("you@company.com")).toBeNull();
    expect(normalizeSupplierEmail("sales@mfindllc..com")).toBeNull();

    fakeDb.supplier.findFirst.mockResolvedValue({ id: "prospect", email: null, phone: null, lastVerifiedAt: null, identityStatus: "DOMAIN_OBSERVED" });
    fakeDb.supplierContact.findFirst.mockResolvedValue(null);
    const candidate = listing(description, page);
    // Simulate old cached evidence with the placeholder first, a raw URI and
    // a duplicate bare address; the URI-keyed citation is the actual source.
    candidate.evidence = { publicContacts: {
      emails: ["you@company.com", raw, actual, "fake@example.com", badLink],
      sourceUrl: page, emailSourceUrls: { [raw]: contact, "you@company.com": page },
    } };
    await upsertProspectFromCandidate(candidate, request.category);
    expect(fakeDb.supplier.updateMany).toHaveBeenCalledTimes(1);
    expect(fakeDb.supplier.updateMany).toHaveBeenCalledWith({
      where: { id: "prospect", email: null, identityStatus: { notIn: ["VERIFIED", "CONTACT_CONFIRMED"] }, lastVerifiedAt: null },
      data: { email: actual },
    });
    expect(fakeDb.supplierContact.create).toHaveBeenCalledTimes(1);
    expect(fakeDb.supplierContact.create).toHaveBeenCalledWith({ data: expect.objectContaining({ email: actual, sourceUrl: contact, isPrimary: false }) });
  });
  it("keeps a verified primary email intact and records new observed mail as non-primary at the exact URL", async () => {
    const verified = { id: "verified-supplier", email: "verified@parts.example", phone: null, identityStatus: "VERIFIED", lastVerifiedAt: new Date() };
    fakeDb.supplier.findFirst.mockResolvedValue(verified);
    fakeDb.supplierContact.findFirst.mockResolvedValue(null);
    const candidate = listing(description);
    const observed = "observed@parts.example";
    const correctUrl = "https://parts.example/about";
    candidate.evidence = { publicContacts: {
      emails: [observed], contactLinks: ["https://parts.example/contact-other"],
      sourceUrl: candidate.sourceUrl, emailSourceUrls: { [observed]: correctUrl },
    } };
    await expect(upsertProspectFromCandidate(candidate, request.category)).resolves.toEqual({ supplierId: verified.id, created: false });
    expect(fakeDb.supplier.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.supplierContact.create).toHaveBeenCalledWith({ data: expect.objectContaining({ email: observed, sourceUrl: correctUrl, isPrimary: false }) });
  });

  it("fills a blank unverified address only behind a write-time verification and blank check", async () => {
    fakeDb.supplier.findFirst.mockResolvedValue({ id: "prospect", email: null, phone: null, lastVerifiedAt: null, identityStatus: "DOMAIN_OBSERVED" });
    fakeDb.supplierContact.findFirst.mockResolvedValue(null);
    const candidate = listing(description);
    candidate.evidence = { publicContacts: { emails: ["enquiries@parts.example"], sourceUrl: candidate.sourceUrl } };
    await upsertProspectFromCandidate(candidate, request.category);
    expect(fakeDb.supplier.updateMany).toHaveBeenCalledWith({
      where: { id: "prospect", email: null, identityStatus: { notIn: ["VERIFIED", "CONTACT_CONFIRMED"] }, lastVerifiedAt: null },
      data: { email: "enquiries@parts.example" },
    });
  });
});
