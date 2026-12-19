import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { enrichCandidatesWithPublicContacts, webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import { fetchPublicResource, setPublicPageFetcherForTests } from '../src/lib/sourcing/pages';
import type { SourcingCandidate } from '../src/lib/sourcing/types';
import { runDeepResearchForItem } from "../src/lib/sourcing/research/engine";
import { productDiscoveryDescription } from "../src/lib/sourcing/productSearch";
import { reuseSourcingWork, sourcingWorkKey } from "../src/lib/sourcing/sharedWork";
import { compareSourcedSuppliers } from "../src/lib/sourcing/aiCompare";
import { augmentPlanWithAi, buildResearchPlan } from "../src/lib/sourcing/research/planner";

vi.mock("../src/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      WEB_SEARCH_PROVIDER: "tavily",
      TAVILY_API_KEY: "repeat-fixture",
      SERPER_API_KEY: "repeat-fixture",
      BRAVE_SEARCH_API_KEY: "",
      AI_PROVIDER: "gemini",
      AI_API_KEY: "repeat-fixture",
      AI_MODEL: "mock-gemini",
      AI_BASE_URL: "https://fixture.example/v1",
      FIXED_USD_AED: 3.6725,
    },
  };
});

vi.mock("../src/lib/sourcing/pages", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/sourcing/pages")>(),
  fetchPublicResource: vi.fn(),
}));

const org = `repeat-${randomUUID()}`;
const otherOrg = `repeat-${randomUUID()}`;
const within = <T,>(work: () => Promise<T>, organizationId = org) =>
  runWithTenant({ organizationId, source: "test" }, work);

function mockProviders() {
  const text = "Carbon steel ASTM A234 WPB long radius elbow, 6 inch, schedule 40, class 150, butt weld.";
  const url = "https://fixture.example/products/elbow";
  const fetchMock = vi.fn(async (input: string | URL) => {
    await delay(70);
    switch (new URL(input).hostname) {
      case "api.tavily.com":
        return Response.json({ results: [{ title: "Elbow supplier", url, content: text }] });
      case "google.serper.dev":
        return Response.json({ organic: [{ title: "Pipe fitting supplier", link: url, snippet: text }] });
      case "fixture.example":
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ claims: [] }) } }],
          model: "mock-gemini",
          usage: { prompt_tokens: 150, completion_tokens: 30 },
        });
      default:
        throw new Error("Unexpected outbound request in repeat-product test");
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(fetchPublicResource).mockResolvedValue({
    ok: true,
    status: "OK",
    finalUrl: url,
    contentType: "text/html",
    text,
    body: Buffer.from(`<html><title>Elbow supplier</title><body>${text}</body></html>`),
    links: [],
    truncated: false,
  });
  return fetchMock;
}

beforeAll(async () => {
  await rawDb.organization.createMany({
    data: [
      { id: org, slug: org, name: "Repeat-product fixture", country: "AE" },
      { id: otherOrg, slug: otherOrg, name: "Separate tenant fixture", country: "AE" },
    ],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

afterAll(async () => {
  await rawDb.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
});

describe("tenant-scoped supplier research reuse", () => {

  it("preserves old official page observation timestamps on cache reuse and does not stamp legacy hits", async () => {
    const fetchPage = vi.fn(async () => { throw new Error("No public network allowed in this fixture"); });
    setPublicPageFetcherForTests(fetchPage);
    try {
      const checkedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
      async function cachedCase(legacy: boolean) {
        const site = `https://${legacy ? "legacy" : "dated"}-${randomUUID()}.example`;
        const product = site + "/product/gate-valve";
        const contact = site + "/contact";
        const email = "sales@" + new URL(site).hostname;
        const productText = "Gate valve DN25 SS316 API 600";
        const productHtml = '<p>' + productText + '</p><a href="/contact">Contact us</a>';
        const contactHtml = '<a href="mailto:' + email + '">Sales</a>';
        await rawDb.searchCache.createMany({ data: [
          { url: product, html: productHtml, text: productText, links: ["/contact"] },
          { url: contact, html: contactHtml, text: email, links: [] },
        ].map(({ url, html, text, links }) => ({
          organizationId: org,
          cacheKey: sourcingWorkKey("PUBLIC_PAGE", { url, contactCheckVersion: 2 }),
          kind: "PUBLIC_PAGE", expiresAt: new Date(Date.now() + 3600_000),
          payloadJson: JSON.stringify({
            page: { ok: true, status: "OK", finalUrl: url, html, text, links },
            ...(legacy ? {} : { observedAt: checkedAt }),
          }),
        })) });
        const candidate: SourcingCandidate = {
          adapter: webSearchAdapter.key, sourceUrl: product, title: productText, supplierName: "Fixture", retrievedAt: new Date(),
        };
        await within(() => enrichCandidatesWithPublicContacts([candidate], {
          request: { description: productText, unit: "pcs", quantity: 1 }, fetchPages: true,
        }));
        expect(candidate.evidence?.firstPartyListing).toMatchObject({ sourceUrl: product, observedAt: legacy ? null : checkedAt });
        expect(candidate.evidence?.contactProvenance).toContainEqual(expect.objectContaining({
          sourceUrl: contact, retrievedAt: legacy ? null : checkedAt, emails: [email],
        }));
      }
      await cachedCase(false);
      await cachedCase(true);
      expect(fetchPage).not.toHaveBeenCalled();
    } finally {
      setPublicPageFetcherForTests(null);
    }
  });
  it("shares paid search, page reading, and Gemini extraction across concurrent enquiries and a later order", async () => {
    const http = mockProviders();
    const makeLine = async (quantity: number) => {
      const enquiry = await rawDb.enquiry.create({
        data: { organizationId: org, channel: "MANUAL", publicRef: randomUUID(), rawText: "6 inch elbow", deliveryLocation: "Dubai, UAE" },
      });
      return rawDb.enquiryItem.create({
        data: {
          organizationId: org, enquiryId: enquiry.id, description: "Carbon steel long radius elbow",
          category: "Pipe Fittings", size: "6 inch", material: "Carbon Steel", grade: "WPB",
          schedule: "SCH 40", pressureRating: "Class 150", standard: "ASTM A234",
          quantity, quantityToSource: quantity, unit: "pcs",
        },
      });
    };
    const [first, second, later] = await Promise.all([makeLine(10), makeLine(25), makeLine(5)]);
    const research = (item: typeof first) => within(() =>
      runDeepResearchForItem(item.id, { maxRounds: 1, maxQueries: 2, maxUrls: 1 }),
    );
    const [a, b] = await Promise.all([research(first), research(second)]);
    const c = await research(later);
    const ids = [a.runId!, b.runId!, c.runId!];
    expect(new Set(ids).size).toBe(3);
    expect([a, b, c].map((result) => result.exact)).toEqual([1, 1, 1]);
    expect(http.mock.calls.filter(([url]) => String(url).includes("tavily.com"))).toHaveLength(2);
    expect(http.mock.calls.filter(([url]) => String(url).includes("serper.dev"))).toHaveLength(2);
    expect(http.mock.calls.filter(([url]) => String(url).includes("/chat/completions"))).toHaveLength(1);
    expect(fetchPublicResource).toHaveBeenCalledTimes(1);
    expect(c.coverage.find((row) => row.adapter === "PUBLIC_WEB")).toMatchObject({
      providerRequests: 0, reusedProviderResponses: 4,
    });
    expect(await rawDb.researchCostReservation.count({ where: { runId: { in: ids } } })).toBe(6);
    expect(await rawDb.researchPage.count({ where: { runId: { in: ids }, status: "FETCHED" } })).toBe(3);
    const offers = await rawDb.supplierOffer.findMany({ where: { enquiryItemId: { in: [first.id, second.id, later.id] } } });
    expect(new Set(offers.map((offer) => offer.enquiryItemId)).size).toBe(3);
    expect(offers.every((offer) => offer.verificationStatus === "UNVERIFIED")).toBe(true);
    expect(new Set(offers.map((offer) => offer.quotedAt?.getTime())).size).toBe(1);
  });

  it("keeps provider depth, geography and tenants separate and still supports live diagnostics", async () => {
    const http = mockProviders();
    const query = `fixture hammer ${randomUUID()}`;
    const context = { request: { description: "Hammer", unit: "pcs", quantity: 3 }, fetchPages: true, providerStrategy: "AGGREGATE" as const };
    await within(() => webSearchAdapter.search([query], { ...context, country: "AE" }));
    await within(() => webSearchAdapter.search([query], { ...context, country: "SA", searchDepth: "advanced" }));
    const repeat = await within(() => webSearchAdapter.search([query], {
      ...context, request: { ...context.request, quantity: 20 }, country: "ae", fetchPages: false,
    }));
    expect(repeat.providerRuns?.map((run) => [run.requests, run.reused])).toEqual([[0, true], [0, true]]);
    expect(http).toHaveBeenCalledTimes(4);
    await within(() => webSearchAdapter.search([query], { ...context, country: "AE" }), otherOrg);
    await within(() => webSearchAdapter.search([query], { ...context, country: "AE", forceLiveSearch: true }));
    expect(http).toHaveBeenCalledTimes(8);
  });

  it("recovers expired leases and never serves failed work as cached evidence", async () => {
    const request = ["lease", randomUUID()];
    await rawDb.searchCache.create({
      data: {
        organizationId: org, cacheKey: sourcingWorkKey("QUICK_PAGE", request),
        kind: "SOURCING_LEASE", payloadJson: "interrupted-worker", expiresAt: new Date(0),
      },
    });
    const failed = () => reuseSourcingWork("QUICK_PAGE", request, async () => { throw new Error("timeout"); }, () => 10_000);
    await expect(within(failed)).rejects.toThrow("timeout");
    const reload = vi.fn(async () => "supplier evidence");
    const read = () => reuseSourcingWork("QUICK_PAGE", request, reload, () => 10_000);
    expect(await within(read)).toEqual({ value: "supplier evidence", reused: false });
    expect(await within(read)).toEqual({ value: "supplier evidence", reused: true });
    expect(reload).toHaveBeenCalledTimes(1);
    await rawDb.searchCache.update({
      where: { organizationId_cacheKey: { organizationId: org, cacheKey: sourcingWorkKey("QUICK_PAGE", request) } },
      data: { expiresAt: new Date(0) },
    });
    expect(await within(read)).toEqual({ value: "supplier evidence", reused: false });
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reuses an identical Quick AI comparison but reassesses a different order quantity", async () => {
    const http = vi.fn(async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ shortlist: [], summary: "Requires supplier confirmation." }) } }],
      model: "mock-gemini",
      usage: { prompt_tokens: 150, completion_tokens: 30 },
    }));
    vi.stubGlobal("fetch", http);
    const request = { description: "16 oz claw hammer", quantity: 10, unit: "pcs" };
    const candidates = [{
      adapter: "PUBLIC_WEB", supplierName: "Fixture Tools", title: "16 oz claw hammer",
      sourceUrl: "https://fixture.example/tools/hammer", retrievedAt: new Date(), moq: 10,
    }];
    const compare = (quantity: number) => within(() =>
      compareSourcedSuppliers({ request: { ...request, quantity }, candidates }),
    );
    expect(await compare(10)).not.toBeNull();
    expect(await compare(10)).not.toBeNull();
    expect(http).toHaveBeenCalledTimes(1);
    expect(await compare(5)).not.toBeNull();
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("reuses supplemental product queries across quantities while retaining each quantity on its plan", async () => {
    const http = vi.fn(async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        queries: [{
          query: "16 oz hammer supplier catalogue in Sharjah", category: "CATALOGUE",
          objective: "Find an industrial catalogue.", reason: "Check the head type.",
          requiredEvidence: "Find the hammer head weight and type.",
        }],
      }) } }],
      model: "mock-gemini",
      usage: { prompt_tokens: 150, completion_tokens: 30 },
    }));
    vi.stubGlobal("fetch", http);
    const planFor = (quantity: number) => buildResearchPlan({
      id: randomUUID(), enquiryId: randomUUID(), description: "16 oz claw hammer", category: "Tools",
      brand: null, size: null, material: null, grade: null, pressureRating: null, schedule: null,
      standard: null, quantity, unit: "pcs", missingFields: "[]", industrialSpecJson: null, fastenerSpecJson: null,
    }, { location: "UAE" });
    const plan = (quantity: number) => within(() => augmentPlanWithAi(planFor(quantity)));
    const first = await plan(10);
    const second = await plan(25);
    expect(http).toHaveBeenCalledTimes(1);
    expect(first.source).toBe("AI_ASSISTED");
    expect(first.queries).toEqual(second.queries);
    expect([first.product.quantity, second.product.quantity]).toEqual([10, 25]);
  });

  it("uses verified equivalent wording and retains unknown or changed specifications", async () => {
    await rawDb.knowledgeRecord.createMany({
      data: [
        { from: "16 oz hammer claw", to: "16 oz claw hammer" },
        { from: "hammer", to: "16 oz claw hammer" },
      ].map(({ from, to }) => ({
        organizationId: org, kind: "PRODUCT_ALIAS", status: "VERIFIED", scope: "PRODUCT", attribute: "alias",
        subjectKey: from, scopeRef: from, valueJson: JSON.stringify({ from, to }), originalValueJson: JSON.stringify({ from }),
      })),
    });
    expect(await within(() => productDiscoveryDescription("16 oz hammer claw"))).toBe("16 oz claw hammer");
    expect(await within(() => productDiscoveryDescription("hammer"))).toBe("hammer");
    expect(await within(() => productDiscoveryDescription("16 oz hammer claw"), otherOrg)).toBe("16 oz hammer claw");
  });
});
