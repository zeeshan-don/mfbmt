import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/env", () => ({
  env: {
    WEB_SEARCH_PROVIDER: "auto",
    TAVILY_API_KEY: "tavily-test-key",
    SERPER_API_KEY: "serper-test-key",
    BRAVE_SEARCH_API_KEY: "brave-test-key",
    SEARCH_MAX_RESULTS: 5,
    SEARCH_REQUEST_TIMEOUT_MS: 1000,
  },
  isDemoMode: false,
  isProd: false,
  MAX_UPLOAD_MB: 12,
}));

import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";

const baseContext = {
  request: {
    description: "Drop-in anchor M10 carbon steel",
    quantity: 500,
    unit: "pcs",
    category: "Anchors",
    material: "Carbon Steel",
    size: "M10",
  },
  fetchPages: false,
};

const queries = ["drop-in anchor M10 carbon steel zinc plated"];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

function providerResponses(input: RequestInfo | URL): Response {
  const url = String(input);
  if (url.includes("api.tavily.com")) {
    return jsonResponse({
      results: [{ title: "Drop-in anchor M10 zinc", url: "https://supplier-a.example/drop-in-m10", content: "M10 drop-in anchor, zinc plated" }],
    });
  }
  if (url.includes("google.serper.dev")) {
    return jsonResponse({
      organic: [{ title: "Drop-in anchor M10 carbon steel", link: "https://supplier-b.example/anchors/m10", snippet: "M10 drop-in anchor, carbon steel" }],
    });
  }
  if (url.includes("api.search.brave.com")) {
    return jsonResponse({
      web: {
        results: [
          { title: "Drop-in anchor M10", url: "https://supplier-c.example/dropin", description: "M10 zinc plated drop-in anchor" },
          // The same page Serper returned: a corroboration, not a new supplier.
          { title: "Drop-in anchor M10", url: "https://supplier-b.example/anchors/m10", description: "duplicate" },
        ],
      },
    });
  }
  return jsonResponse({}, 404);
}

describe("public web provider aggregation", () => {
  it("keeps suppliers from every configured provider in deep mode", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => providerResponses(input));

    const result = await webSearchAdapter.search(queries, {
      ...baseContext,
      providerStrategy: "AGGREGATE",
    });

    const domains = result.candidates.map((candidate) => candidate.supplierName).sort();
    expect(domains).toEqual(["supplier-a.example", "supplier-b.example", "supplier-c.example"]);
    // All three independent indexes were queried for the same query.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.status).toBe("OK");
    expect(result.providerRuns?.map((run) => run.provider).sort()).toEqual(["brave", "serper", "tavily"]);
    // The duplicated URL is one listing, with the second provider recorded.
    const shared = result.candidates.find((candidate) => candidate.sourceUrl?.includes("supplier-b.example"));
    expect(shared?.evidence?.provider).toBe("serper");
    expect(shared?.evidence?.alsoFoundBy).toEqual(["brave"]);
  });

  it("isolates a failed provider and keeps the other providers' results", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("google.serper.dev")) return jsonResponse({ error: "down" }, 503);
      return providerResponses(input);
    });

    const result = await webSearchAdapter.search(queries, {
      ...baseContext,
      providerStrategy: "AGGREGATE",
    });

    expect(result.status).toBe("PARTIAL");
    expect(result.candidates.length).toBeGreaterThanOrEqual(2);
    expect(result.providerRuns?.some((run) => run.provider === "serper" && run.status === "FAILED")).toBe(true);
    expect(result.note).toMatch(/serper failed/i);
  });

  it("still stops at the first successful provider in fallback mode", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => providerResponses(input));

    const result = await webSearchAdapter.search(queries, baseContext);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.candidates.map((candidate) => candidate.supplierName)).toEqual(["supplier-a.example"]);
  });

  it("attributes a directory listing to the merchant, not the marketplace domain", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api.tavily.com")) {
        return jsonResponse({
          results: [
            {
              title: "Shenzhen Fastener Co., Ltd - Alibaba.com",
              url: "https://www.alibaba.com/product-detail/drop-in-anchor_1600001.html",
              content: "M10 drop-in anchor zinc plated",
            },
          ],
        });
      }
      if (url.includes("google.serper.dev")) {
        return jsonResponse({
          organic: [
            {
              title: "Gulf Bolts Trading LLC - Alibaba.com",
              link: "https://www.alibaba.com/product-detail/drop-in-anchor_1600002.html",
              snippet: "M10 drop-in anchor carbon steel",
            },
          ],
        });
      }
      return jsonResponse({ web: { results: [] } });
    });

    const result = await webSearchAdapter.search(queries, {
      ...baseContext,
      providerStrategy: "AGGREGATE",
    });

    const names = result.candidates.map((candidate) => candidate.supplierName).sort();
    expect(names).toEqual(["Gulf Bolts Trading LLC", "Shenzhen Fastener Co., Ltd"]);
    for (const candidate of result.candidates) {
      expect(candidate.evidence?.directoryPlatform).toBe("alibaba.com");
      expect(candidate.evidence?.listingType).toBe("DIRECTORY_LISTING");
    }
  });
});
