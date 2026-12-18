import { expect, it, vi } from "vitest";
import { env } from "../src/lib/env";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import { setPublicPageFetcherForTests } from "../src/lib/sourcing/pages";

it("still enforces a 20-page host budget on concurrent uncached fetches", async () => {
  const originalProvider = env.WEB_SEARCH_PROVIDER;
  const originalKey = env.TAVILY_API_KEY;
  const originalSerper = env.SERPER_API_KEY;
  const originalBrave = env.BRAVE_SEARCH_API_KEY;
  let searchCalls = 0;
  const host = "https://new-page-budget-fixture.example";
  const site = vi.fn(async (raw: string) => {
    expect(new URL(raw).origin).toBe(host);
    return {
      ok: true as const, finalUrl: raw, status: "OK" as const,
      text: "Synthetic valve product", html: "<p>Synthetic valve product</p>", links: [],
    };
  });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) !== "https://api.tavily.com/search" || init?.method !== "POST") {
      throw new Error("Only the fixture search provider is accepted.");
    }
    if (JSON.parse(String(init.body)).api_key !== "not-a-real-key") throw new Error("Unexpected provider key.");
    searchCalls++;
    return Response.json({ results: [{ url: host + "/product/" + searchCalls, title: "Valve " + searchCalls, content: "Synthetic industrial valve product" }] });
  });
  setPublicPageFetcherForTests(site);
  env.WEB_SEARCH_PROVIDER = "tavily";
  env.TAVILY_API_KEY = "not-a-real-key";
  env.SERPER_API_KEY = "";
  env.BRAVE_SEARCH_API_KEY = "";
  try {
    const searches = Array.from({ length: 12 }, (_, index) =>
      webSearchAdapter.search(["fixture valve " + index], {
        request: { description: "Valve", quantity: 1, unit: "pcs" },
        fetchPages: true, providerStrategy: "FALLBACK", forceLiveSearch: true,
      }),
    );
    const results = await Promise.all(searches);
    expect(searchCalls).toBe(12);
    expect(results.every((result) => result.status === "OK" && result.candidates.length === 1)).toBe(true);
    expect(site).toHaveBeenCalledTimes(20);
    expect(results.some((result) => {
      const contacts = result.candidates[0].evidence?.publicContacts as { siteStatus?: string } | undefined;
      return contacts?.siteStatus === "INACCESSIBLE";
    })).toBe(true);
  } finally {
    setPublicPageFetcherForTests(null);
    network.mockRestore();
    env.WEB_SEARCH_PROVIDER = originalProvider;
    env.TAVILY_API_KEY = originalKey;
    env.SERPER_API_KEY = originalSerper;
    env.BRAVE_SEARCH_API_KEY = originalBrave;
  }
}, 15_000);
