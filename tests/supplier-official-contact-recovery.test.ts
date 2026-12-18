import { afterEach, describe, expect, it, vi } from "vitest";
import { webSearchAdapter, enrichCandidatesWithPublicContacts } from "../src/lib/sourcing/adapters/web";
import { recoverOfficialSupplierContacts, uncheckedOfficialContacts } from "../src/lib/sourcing/contactRecovery";
import { setPublicPageFetcherForTests } from "../src/lib/sourcing/pages";
import type { SourcingCandidate } from "../src/lib/sourcing/types";

function fixturePage(url: string, html: string, text = "", links: string[] = []) {
  return { ok: true as const, status: "OK" as const, finalUrl: url, html, text, links };
}

const notFound = { ok: false as const, status: "FAILED" as const, text: "" as const, note: "HTTP 404" };
const blocked = { ok: false as const, status: "FAILED" as const, text: "" as const, note: "HTTP 403" };

afterEach(() => {
  setPublicPageFetcherForTests(null);
  vi.unstubAllGlobals();
});

describe("official supplier contact recovery", () => {
  it("uses a Contact Us label for /reach-us, prefers sales, and retains exact provenance", async () => {
    const product = "https://safinatlulua.com/products/flanges";
    const contact = "https://safinatlulua.com/reach-us";
    const fetch = vi.fn(async (url: string) => {
      if (url === product) return fixturePage(url, '<footer><a href="/about-us">About</a><a href="/reach-us"><strong>Contact us</strong></a></footer>', "info@safinatlulua.com", ["/about-us", "/reach-us"]);
      if (url === contact) return fixturePage(url, '<a href="mailto:sales&#64;safinatlulua.com">Sales</a><a href="mailto:privacy@safinatlulua.com">Privacy office</a>');
      return notFound;
    });
    const recovered = await recoverOfficialSupplierContacts(product, fetch);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([product, contact]);
    expect(recovered.publicContacts).toMatchObject({
      emails: ["sales@safinatlulua.com", "info@safinatlulua.com"],
      contactCheckStatus: "CHECKED",
      emailSourceUrls: { "sales@safinatlulua.com": contact },
    });
    expect(recovered.contactProvenance.at(-1)?.sourceUrl).toBe(contact);
  });

  it("loses neither a publicly posted alternate-domain address nor its safety distinction", async () => {
    const product = "https://sjsenersol.com/product/sockolet/";
    const contact = "https://sjsenersol.com/contact/";
    const fetch = vi.fn(async (url: string) => {
      if (url === product) return fixturePage(url, '<a href="/contact/">Get Quote</a>', "", ["/contact/"]);
      if (url === contact) return fixturePage(url, '<a href="mailto:info@sjsenersol.ae?subject=RFQ">Sales email</a>', "info@sjsenersol.ae");
      return notFound;
    });
    const result = await recoverOfficialSupplierContacts(product, fetch);
    expect(result.publicContacts).toMatchObject({
      emails: [],
      observedUnverifiedEmails: ["info@sjsenersol.ae"],
      emailSourceUrls: { "info@sjsenersol.ae": contact },
    });
  });

  it("shows real form-only contacts, not a newsletter form or a bare Contact link", async () => {
    const root = "https://form-supplier.test/";
    const result = await recoverOfficialSupplierContacts(root, async (url) =>
      url === root ? fixturePage(url, '<form><input type="email"><button>Subscribe</button></form><a href="/contact">Contact</a>', "", ["/contact"])
        : fixturePage(url, '<form><input type="email"><textarea name="message"></textarea><button>Send enquiry</button></form>'),
    );
    expect(result.publicContacts).toMatchObject({ emails: [], hasContactForm: true, contactCheckStatus: "CHECKED" });
    expect(result.publicContacts.contactLinks).toContain(root + "contact");
    const newsletter = await recoverOfficialSupplierContacts(root, async (url) => url === root
      ? fixturePage(url, '<form><input type="email"><button>Subscribe</button></form>')
      : notFound);
    expect(newsletter.publicContacts.hasContactForm).toBe(false);
  });

  it("refuses contact evidence from another site's redirect and labels blocked checks", async () => {
    const product = "https://blocked-supplier.test/product";
    const fetch = vi.fn(async (url: string) => url === product
      ? fixturePage("https://different-supplier.test/contact", "<p>sales@different-supplier.test</p>", "sales@different-supplier.test")
      : blocked);
    const result = await recoverOfficialSupplierContacts(product, fetch);
    expect(result.publicContacts).toMatchObject({ emails: [], observedUnverifiedEmails: [], siteStatus: "BLOCKED", contactCheckStatus: "INCOMPLETE", pagesFetched: 0 });
    expect(result.contactProvenance).toEqual([]);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("shares official contact evidence across distinct product results on the same host, not a directory", async () => {
    const root = "https://oeml.ae";
    const product = root + "/products/pipe-fittings/";
    const contact = root + "/contact/";
    const candidate = (sourceUrl: string, title: string): SourcingCandidate => ({
      adapter: webSearchAdapter.key, sourceUrl, title, supplierName: title, retrievedAt: new Date(),
      evidence: { productMarker: title, publicContacts: uncheckedOfficialContacts(sourceUrl) },
    });
    const targets = [candidate(product, "elbows"), candidate("https://www.oeml.ae/products/tees/", "tees"), candidate("https://www.alibaba.com/product/one", "marketplace")];
    const fetch = vi.fn(async (url: string) => {
      if (url === product) return fixturePage(url, '<a href="/contact/">Contact Us</a>', "", ["/contact/"]);
      if (url === contact) return fixturePage(url, '<a href="mailto:sales@oeml.ae">Sales</a>');
      return notFound;
    });
    setPublicPageFetcherForTests(fetch);
    await enrichCandidatesWithPublicContacts(targets, {
      request: { description: "Steel pipe fittings", quantity: 1, unit: "pcs" },
      fetchPages: true,
      forceLiveSearch: true,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([product, contact]);
    expect(targets[0].evidence?.publicContacts).toMatchObject({ emails: ["sales@oeml.ae"], emailSourceUrls: { "sales@oeml.ae": contact } });
    expect(targets[1].evidence?.publicContacts).toEqual(targets[0].evidence?.publicContacts);
    expect(targets[1].evidence?.productMarker).toBe("tees");
    expect(targets[2].evidence?.publicContacts).toMatchObject({ emails: [], contactCheckStatus: "NOT_CHECKED" });
  });
});
