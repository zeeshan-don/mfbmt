import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const { findPolicy, findReplies, parents, owner } = vi.hoisted(() => ({ findPolicy: vi.fn(), findReplies: vi.fn(), parents: vi.fn(), owner: vi.fn() }));
vi.mock("../src/lib/db", () => ({ db: {
  outboundMessage: {findMany:parents}, sourcingPolicy: { findUnique: findPolicy }, supplierEmailReply: { findMany: findReplies },
} }));
vi.mock("../src/lib/auth", () => ({ requireOwner: owner }));
vi.mock("../src/lib/procurement/supplierCorrespondenceView",()=>({readNativePreliminaryCorrespondence:vi.fn().mockResolvedValue(null),readNativeOrdinaryCorrespondence:vi.fn().mockResolvedValue(null)}));
import Page from "../src/app/(app)/suppliers/replies/page";
beforeEach(() => { findPolicy.mockReset(); findReplies.mockReset(); parents.mockReset(); owner.mockReset().mockResolvedValue({id:"owner",organizationId:"sample-org",organizationTimezone:"UTC"}); });
describe("supplier correspondence landing page", () => {
  it("shows both grouped and unlinked messages in a read-only timeline without review prompts", async () => {
    findPolicy.mockResolvedValue({ commercialWorkflow: "OWNER_APPROVAL" });
    findReplies.mockResolvedValue([
      { id:"a", matchingStatus:"MATCHED", subject:"Re: grouped RFQ", fromAddress:"a@example.test", receivedAt:new Date("2025-01-02") },
      { id:"b", matchingStatus:"UNMATCHED", subject:"Unlinked quote", fromAddress:"b@example.test", receivedAt:new Date("2025-01-01") },
    ]);
    const html = renderToStaticMarkup(await Page({ searchParams:Promise.resolve({}) }));
    expect(findPolicy).not.toHaveBeenCalled();
    expect(findReplies.mock.calls[0][0].where).toEqual({ organizationId:"sample-org" });
    expect(html).toContain("Re: grouped RFQ"); expect(html).toContain("Unlinked quote");
    expect(html).toContain("Linked to request"); expect(html).toContain("Not linked");
    expect(html).not.toMatch(/<form|Replies to review|needs your approval|Verify offer/i);
    expect(html).toContain("/suppliers/replies?view=tools");
  });
  it.each([null,{commercialWorkflow:"LEGACY_STANDING"}])("keeps all correspondence visible independently of missing or historical company policy %j", async (historicalPolicy) => {
    findPolicy.mockResolvedValue(historicalPolicy);
    findReplies.mockResolvedValue([
      {id:"h",matchingStatus:"NEEDS_REVIEW",subject:"Retained earlier correspondence",fromAddress:"supplier@example.test",receivedAt:new Date("2025-01-02")},
      {id:"m",matchingStatus:"MATCHED",subject:"Matched earlier RFQ",fromAddress:"matched@example.test",receivedAt:new Date("2025-01-01")},
    ]);
    const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({})}));
    expect(findPolicy).not.toHaveBeenCalled();
    expect(findReplies.mock.calls[0][0].where).toEqual({organizationId:"sample-org"});
    expect(html).toContain("Supplier correspondence");expect(html).toContain("Retained earlier correspondence");expect(html).toContain("Matched earlier RFQ");expect(html).toContain("Linked to request");expect(html).toContain("Not linked");
    expect(html).not.toMatch(/<form|Replies to review|needs your approval|Verify offer|you must choose the RFQ/i);
  });
  it("keeps explicitly requested historical details read-only and excludes a foreign nested supplier, quote or attachment",async()=>{
    findReplies.mockResolvedValue([{
      id:"retained",matchingStatus:"NEEDS_REVIEW",subject:"Retained historical supplier reply",fromAddress:"owned@example.test",fromName:"Current sender",receivedAt:new Date("2025-01-02"),bodySummary:"Retained source only",extractedJson:"{}",correlationJson:"{}",attachmentsJson:"[]",
      supplierId:"foreign",supplier:{organizationId:"foreign-org",name:"SECRET FOREIGN SUPPLIER"},supplierQuoteId:"foreign-quote",supplierQuote:{organizationId:"foreign-org",id:"foreign-quote"},attachments:[{organizationId:"foreign-org",id:"foreign-file",filename:"SECRET FOREIGN FILE"}],
    }]);
    const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({view:"tools"})}));
    expect(findReplies).toHaveBeenCalledWith(expect.objectContaining({where:{organizationId:"sample-org"},include:expect.objectContaining({attachments:{where:{organizationId:"sample-org"}}})}));
    expect(html).toContain("Historical supplier reply details");expect(html).toContain("Retained historical supplier reply");expect(html).toContain("Retained source only");expect(html).toContain("Current sender");expect(html).toContain("Historical terms are read-only");
    expect(html).not.toMatch(/SECRET FOREIGN|foreign-file|Historically attached to an RFQ|<form|you must choose the RFQ/i);
  });
  it("does not access correspondence for an unauthorized owner",async()=>{
    owner.mockRejectedValueOnce(Error("Owner access required"));
    await expect(Page({searchParams:Promise.resolve({})})).rejects.toThrow("Owner access required");
    expect(findReplies).not.toHaveBeenCalled();expect(parents).not.toHaveBeenCalled();
  });
});
describe("provisional supplier correspondence", () => {
  const scope={ purpose:"OPTION_PROPOSAL_ONLY",commerciallyUsable:false,outboundId:"s",enquiryId:"e",lineId:null,lines:["A","C"] };
  const meta={mode:"OPTIONS_ONLY",from:"buy@fixture.test",members:[{lineId:"A"},{lineId:"B"},{lineId:"C"}]};
  const parent={id:"s",relatedId:"e",recipient:"vendor@fixture.test",providerMessageId:"p",metadataJson:JSON.stringify(meta)};
  const receipt={id:"r",receivedAt:new Date(0),subject:"Options follow-up",fromAddress:"vendor@fixture.test",mailboxRole:"PROCUREMENT",mailboxAddress:"buy@fixture.test",
    inReplyTo:"<p>",matchingStatus:"UNMATCHED",correlationJson:JSON.stringify(scope)};
  async function render(row=receipt,out=parent){
    findPolicy.mockResolvedValue({commercialWorkflow:"OWNER_APPROVAL"});findReplies.mockResolvedValue([row]);parents.mockResolvedValue([out]);
    return renderToStaticMarkup(await Page({ searchParams:Promise.resolve({}) }));
  }
  it("labels a partial reply to a grouped options revision without treating it as a final price or review task",async()=>{
    const html=await render();expect(html).toContain("Supplier options (not an exact quote)");expect(html).not.toMatch(/Approve price|Verify offer|<form/);
    expect(parents.mock.calls[0][0].where).toMatchObject({organizationId:"sample-org",relatedType:"Enquiry",status:"SENT",id:{in:["s"]},
      kind:{in:["SUPPLIER_OPTIONS_REHEARSAL","SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"]}});
  });
  it.each(["UNRESOLVED","PARTIAL"] as const)("shows %s attachment status passively for a scoped native receipt",async state=>{
    const claim={...scope,sourceFormat:"options-tabular-attachment-v1",attachmentState:state,providerNativeReplyId:"r-native",
      providerReceivedAt:receipt.receivedAt.toISOString(),lines:state==="PARTIAL"?scope.lines:[]};
    const html=await render({...receipt,matchingStatus:state==="PARTIAL"?"MATCHED":"UNMATCHED",correlationJson:JSON.stringify(claim)});
    expect(html).toContain(state==="UNRESOLVED"?"Supplier attachment not read":"Some attachment rows read");
    expect(html).toContain("This reply was not used for pricing.");
    expect(html).not.toMatch(/Approve price|Verify offer|<form/);
  });
  it.each(["wrong-time","wrong-address","wrong-parent","unchecked-format","nonempty-unresolved"])("does not mislabel an attachment without current delivery evidence: %s",async change=>{
    const claim={...scope,sourceFormat:change==="unchecked-format"?"options-envelope-v1":"options-tabular-attachment-v1",
      attachmentState:"UNRESOLVED",providerNativeReplyId:"r-native",providerReceivedAt:new Date(change==="wrong-time"?10:0).toISOString(),
      lines:change==="nonempty-unresolved"?["A"]:[]};
    const row={...receipt,correlationJson:JSON.stringify(claim),inReplyTo:change==="wrong-parent"?"other":"<p>",
      mailboxAddress:change==="wrong-address"?"other@fixture.test":receipt.mailboxAddress};
    expect(await render(row)).not.toContain("Supplier attachment not read");
  });
  it("retains old separately bound single-row replies",async()=>{
    const html=await render({...receipt,correlationJson:JSON.stringify({...scope,lines:undefined,lineId:"one"})},
        {...parent,metadataJson:JSON.stringify({...meta,members:undefined,lineId:"one"})});
    expect(html).toContain("Supplier options (not an exact quote)");
  });
  it.each(["foreign-line","duplicate-line","empty-lines","mixed-single","wrong-recipient","wrong-mailbox","wrong-parent","wrong-enquiry","wrong-mode"])("does not claim an evidenced option link: %s",async(key)=>{
    const c={...scope,lines:key==="foreign-line"?["A","other"]:key==="duplicate-line"?["A","A"]:key==="empty-lines"?[]:["A","C"],lineId:key==="mixed-single"?"A":null};
    const row={...receipt,correlationJson:JSON.stringify(c),mailboxRole:key==="wrong-mailbox"?"SALES":"PROCUREMENT",inReplyTo:key==="wrong-parent"?"other":"<p>"};
    const out={...parent,relatedId:key==="wrong-enquiry"?"other":"e",recipient:key==="wrong-recipient"?"different@fixture.test":parent.recipient,metadataJson:JSON.stringify({...meta,mode:key==="wrong-mode"?"EXACT":"OPTIONS_ONLY"})};
    expect(await render(row,out)).not.toContain("Supplier options (not an exact quote)");
  });
});
