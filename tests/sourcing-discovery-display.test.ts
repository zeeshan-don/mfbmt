import { expect, it } from "vitest";
import { discoveryDisplay, discoverySummary, optionResearchDisplay, providerOutcomeLabel, publicLeadUrl, supplierContactStatusLabel, officialContactPageUrl } from "../src/lib/workflow/sourcing-discovery-display";

const row = (status: string, data: object = {}) => ({
  enquiryItemId: "line", status, resultJson: JSON.stringify(data), updatedAt: new Date(0),
});

it("shows owner-facing options-stage work, not 'skipped', delivered email or exact supplier qualification",()=>{
 const x=row("SKIPPED",{action:"OPTIONS_DISCOVERY",optionObservations:1,inventoryStatus:"CLARIFY",toSource:null,
  shortlist:[{supplierId:"s",name:"Real fixture business",hasCurrentFirstPartyProof:true,signals:[{kind:"WORKSPACE_CATALOGUE"}]}]});
 const history=row("SKIPPED",{action:"OPTIONS_DISCOVERY",optionObservations:0,retryDisposition:"SCHEDULED",shortlist:[{supplierId:"h",name:"Past seller",signals:[{kind:"FULFILLED_PURCHASE"}]}]});
 expect(discoveryDisplay(x)).toMatchObject({label:"Verified contact for nonbinding RFQ: 1",qualified:0});
 expect(optionResearchDisplay(x)).toMatchObject({eligible:1,shortage:null,leads:[{name:"Real fixture business",source:"Official catalogue and contact; Workspace catalogue"}]});
 expect(discoveryDisplay(history)?.label).toBe("Supplier search retry scheduled");
 expect(discoverySummary([x,history])).toEqual({checked:2,leads:0,noMatch:0,skipped:0,failed:0,waiting:1});
});
it("reports a completed unattended run with zero candidates, without claiming a successful web search", () => {
  const rows = Array.from({ length: 47 }, () => row("DONE", { action: "DISCOVER", qualified: [] }));
  expect(discoveryDisplay(rows[0])?.label).toBe("No qualifying suppliers");
  expect(discoverySummary(rows)).toEqual({ checked: 47, leads: 0, noMatch: 47, skipped: 0, failed: 0, waiting: 0 });
});

it("distinguishes queued, stock-covered, skipped, failed and positive discovery", () => {
  const rows = [row("PENDING"), row("SKIPPED"), row("FAILED"),
    row("DONE", { action: "NONE" }), row("DONE", { action: "DISCOVER", qualified: [{ supplierId: "s" }] })];
  expect(discoverySummary(rows)).toEqual({ checked: 2, leads: 1, noMatch: 0, skipped: 1, failed: 1, waiting: 1 });
  expect(discoveryDisplay(rows[3])?.label).toBe("Covered by stock");
  expect(discoveryDisplay(rows[4])?.label).toBe("Supplier leads found");
  expect(discoveryDisplay(undefined)).toBeNull();
});

it("shows provider outcomes without exposing raw provider text", () => {
  expect(providerOutcomeLabel("PARTIAL")).toBe("Web search incomplete; some results may have been checked");
  expect(providerOutcomeLabel("EMPTY")).toBe("Web search returned no usable results");
  expect(providerOutcomeLabel("FAILED")).toBe("Web search failed");
  expect(providerOutcomeLabel("authorization: SECRET")).toBeNull();
});

it("only links public HTTP(S) sources and removes URL tokens", () => {
  expect(publicLeadUrl("https://vendor.example/catalog?token=secret#item")).toBe("https://vendor.example/catalog");
  expect(publicLeadUrl("https://username:password@vendor.example")).toBeNull();
  expect(publicLeadUrl("http://127.0.0.1/")).toBeNull();
  expect(publicLeadUrl("javascript:alert(1)")).toBeNull();
});

it("distinguishes verified email, missing evidence, alternate routes and incomplete website checks", () => {
  expect(supplierContactStatusLabel({ contactCheckStatus: "CHECKED", hasPublishedReviewEmail: true })).toBe("Published email needs verification");
  expect(supplierContactStatusLabel({})).toBe("Public email not verified yet");
  expect(supplierContactStatusLabel({ contactCheckStatus: "CHECKED", hasContactForm: true, hasPublicPhone: true })).toBe("No public email found on the pages checked; published contact form and phone available");
  expect(supplierContactStatusLabel({ siteStatus: "ROBOTS" })).toBe("Official website could not be fully checked");
  expect(supplierContactStatusLabel({ contactCheckStatus: "INCOMPLETE" })).toBe("Public contact check incomplete");
  expect(supplierContactStatusLabel({ hasPublicEmail: true, siteStatus: "BLOCKED" })).toBe("Public email recorded");
});

it("only links a separate, safe official contact page on the catalogue host", () => {
  expect(officialContactPageUrl("https://www.vendor.example/catalog", "https://vendor.example/contact?token=secret")).toBe("https://vendor.example/contact");
  expect(officialContactPageUrl("https://vendor.example/catalog", "https://other.example/contact")).toBeNull();
  expect(officialContactPageUrl("https://vendor.example/catalog", "https://vendor.example/catalog")).toBeNull();
});
