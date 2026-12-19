import { describe, expect, it } from "vitest";
import { identifyStoredHtmlReplyScope, parseInboundBody } from "../src/lib/email/inboundBody";
import { currentCustomerQuoteCurrency, queuedRfqCurrencyIsSupported } from "../src/lib/unattended/rfqCustomerTerms";

function source(body: string, options?: { meta?: unknown; subject?: string }) {
  return { channel:"EMAIL", organizationId:"fixture-tenant", rawText:body, Message:{
    organizationId:"fixture-tenant", channel:"EMAIL", direction:"INBOUND", body, bodyRetained:true,
    subject:options?.subject ?? "RFQ", rawMeta:JSON.stringify(options?.meta ?? { authoredRfqTermsVersion:1 }),
  } };
}

describe("RFQ currency follows the retained authored buyer turn", () => {
  it("preserves explicitly authored currency but not a prior Outlook currency", () => {
    const history="\nFrom: prior@example.invalid\nSent: Monday\nSubject: Old request\nRequested currency: USD";
    expect(currentCustomerQuoteCurrency(source("Please quote in GBP." + history))).toBe("GBP");
    expect(currentCustomerQuoteCurrency(source("Please quote the new parts." + history))).toBeNull();
  });
  it("does not repurpose currency flattened from an archived HTML blockquote", async () => {
    const html="<p>Please quote the new parts.</p><blockquote><p>Requested currency: USD</p></blockquote>";
    const body=(await parseInboundBody({plain:"",html})).text;
    const htmlReplyScope=await identifyStoredHtmlReplyScope(body,html);
    expect(htmlReplyScope).toEqual(expect.objectContaining({authoredLineCount:1}));
    expect(currentCustomerQuoteCurrency(source(body,{meta:{authoredRfqTermsVersion:1,htmlReplyScope}}))).toBeNull();
  });
  it("keeps current HTML terms on an exact proof and rejects an unknown boundary", async () => {
    const html="<p>Requested currency: EUR</p><blockquote><p>Requested currency: USD</p></blockquote>";
    const body=(await parseInboundBody({plain:"",html})).text;
    const htmlReplyScope=await identifyStoredHtmlReplyScope(body,html);
    expect(currentCustomerQuoteCurrency(source(body,{meta:{authoredRfqTermsVersion:1,htmlReplyScope}}))).toBe("EUR");
    expect(currentCustomerQuoteCurrency(source(body,{meta:{authoredRfqTermsVersion:1,htmlReplyScope:{authoredLineCount:null,authoredHasTable:false}}}))).toBeNull();
  });
  it("does not guess a legacy, truncated, cross-tenant or changed original", () => {
    const s=source("Please quote in GBP.");
    expect(currentCustomerQuoteCurrency(source(s.rawText,{meta:{}}))).toBeNull();
    expect(currentCustomerQuoteCurrency(source(s.rawText,{meta:{authoredRfqTermsVersion:1,bodyTruncated:true}}))).toBeNull();
    expect(currentCustomerQuoteCurrency({...s,Message:{...s.Message,organizationId:"different-fixture"}})).toBeNull();
    expect(currentCustomerQuoteCurrency({...s,rawText:"Please quote in USD."})).toBeNull();
    expect(currentCustomerQuoteCurrency({...s,Message:null})).toBeNull();
  });
  it("does not release a queued RFQ whose asserted currency has no current support", () => {
    const s=source("Please quote in EUR.");
    expect(queuedRfqCurrencyIsSupported("RFQ\nRequested quote currency: USD\nPlease reply",s)).toBe(false);
    expect(queuedRfqCurrencyIsSupported("RFQ\nRequested quote currency: EUR\nPlease reply",s)).toBe(true);
    expect(queuedRfqCurrencyIsSupported("RFQ\nRequested quote currency: EUR\n",null)).toBe(false);
    expect(queuedRfqCurrencyIsSupported("RFQ\nPlease state unit price and currency.",s)).toBe(true);
  });
});
