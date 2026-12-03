import { describe, expect, it } from "vitest";
import { extractStructuredPriceFromHtml } from "../src/lib/sourcing/extract";

describe("published price extraction from supplier page markup", () => {
  it("reads a JSON-LD offer price and currency", () => {
    const html = `<html><head><script type="application/ld+json">
      {"@type":"Product","name":"M8 threaded rod","offers":{"@type":"Offer","price":"12.50","priceCurrency":"AED"}}
    </script></head></html>`;
    expect(extractStructuredPriceFromHtml(html)).toMatchObject({ unitPrice: 12.5, currency: "AED" });
  });

  it("reads an Open Graph product price", () => {
    const html = `<meta property="product:price:amount" content="1,250.00"><meta property="product:price:currency" content="usd">`;
    expect(extractStructuredPriceFromHtml(html)).toMatchObject({ unitPrice: 1250, currency: "USD" });
  });

  it("returns nothing when the page publishes no price", () => {
    const html = `<html><body><h1>Threaded rod</h1><p>Request a quote for pricing.</p></body></html>`;
    expect(extractStructuredPriceFromHtml(html)).toEqual({ unitPrice: null, currency: null, priceText: null });
  });
});
