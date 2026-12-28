import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(()=>({enquiry:{count:vi.fn(),findMany:vi.fn()},enquiryItem:{count:vi.fn()},
  approval:{count:vi.fn(),findMany:vi.fn()},appSetting:{findMany:vi.fn()},backgroundJob:{count:vi.fn()},purchaseOrder:{count:vi.fn(),findMany:vi.fn(),groupBy:vi.fn()},commercialFinding:{count:vi.fn()},
  customerQuotation:{findMany:vi.fn()},salesOrder:{findMany:vi.fn()},sourcingAllocationPlan:{findMany:vi.fn(),aggregate:vi.fn()},
  sourcingEvent:{findMany:vi.fn()},sourcingDemand:{findMany:vi.fn()},sourcingBatch:{count:vi.fn()},sourcingMessage:{count:vi.fn()},
  sourcingOfferVersion:{count:vi.fn()},sourcingPolicy:{findFirst:vi.fn()}}));
vi.mock("@/lib/db",()=>({db}));
vi.mock("@/lib/auth",()=>({requireUser:async()=>({organizationId:"o",role:"OWNER",organizationTimezone:"Asia/Dubai",name:"Test owner"}),requireOwner:async()=>({organizationTimezone:"Asia/Dubai"}),requirePermission:async()=>({organizationId:"o",role:"OWNER",organizationTimezone:"Asia/Dubai"})}));
vi.mock("@/lib/integrations/health",()=>({getIntegrationHealth:async()=>[]}));
vi.mock("@/lib/outbound/messages",()=>({recentOutboundMessages:async()=>[]}));
vi.mock("@/app/(app)/observability/outbound-actions",()=>({reconcileOutboundAction:vi.fn()}));
import DashboardPage from "@/app/(app)/(dashboard)/page";
import { attachmentIntegrityDetail, attachmentIntegrityTitle } from "@/lib/workflow/attachmentIntegrityDiagnostic";
import ObservabilityPage from "@/app/(app)/observability/page";
import EnquiriesPage from "@/app/(app)/enquiries/page";
import { PassiveProductEvidence } from "@/components/passive-product-evidence";
import { EnquiryWorkspaceOverview } from "@/components/enquiry-workspace-overview";
import { attentionRows, businessStageLabel, type BusinessOverview } from "@/lib/commercial/overview";
import { enquiryNextStep } from "@/lib/enquiries/workspace";
import { enquiryOverviewAttention } from "@/lib/enquiries/overview-attention";
import {hasPassiveProductRouting, passiveProductReviewReason} from "@/lib/workflow/passiveProductRouting";
const held = {id:"enq",status:"NEEDS_REVIEW", reviewReason:passiveProductReviewReason,
  extractedJson:JSON.stringify({argusProductRouting:{version:1,enquiryId:"enq",messageId:"m",lineCount:2,status:"NEEDS_REVIEW"}}), _count:{items:2}};
const step = {status:"NEEDS_REVIEW", productCount:2,productBlockers:2,sourcingBlockers:0, hasProspectiveSuppliers:false, searchPending:false, allCovered:false};
describe("passive products at owner-facing entry points",()=>{
  beforeEach(()=>{vi.resetAllMocks();db.appSetting.findMany.mockResolvedValue([]);});
  it("renders both the clear line and original conflicting length without forms, owner review or an invented exact offer",()=>{
    const html=renderToStaticMarkup(createElement(PassiveProductEvidence,{lines:[
      {id:"1",lineNo:1,description:"Plain nut",quantity:300,unit:"EA",source:"Plain nut"},
      {id:"2",lineNo:2,description:"M39 bolt",quantity:20,unit:"EA",source:"M39 240 mm; alternate text 200 mm", reasons:["technical_conflict:length"]},
    ].map(l=>({...l,reasons:l.reasons??[]}))}));
    for(const snippet of ["300 EA","20 EA","240 mm","200 mm","technical conflict: length","Unresolved for an exact offer"]) expect(html).toContain(snippet);
    expect(html).not.toMatch(/<form|<button|Review products|buyer clarification|confirm before sourcing/i);
  });
  it("retains approval links and independent transport warnings while suppressing the product checking link",()=>{
    const warning=enquiryOverviewAttention({lines:[{id:"a",lineNo:1,needsProductReview:false,covered:false}],discovery:[],evidence:[],
      sends:[{status:"OUTLOOK_DAILY_QUOTA",lineNumbers:[1]}]});
    const html=renderToStaticMarkup(createElement(EnquiryWorkspaceOverview,{enquiryId:"enq",nextStep:enquiryNextStep({...step,passiveProducts:true,approvalTab:"selling-price"}),
      ready:0,products:2,quoteValue:null,blockers:{products:0,sourcing:0,approvals:1},attention:warning}));
    expect(html).toContain("Review the customer quotation");expect(html).toContain("Outlook reached its daily sending limit");expect(html).not.toContain("Review products");
    expect(enquiryNextStep({...step,passiveProducts:true,approvalTab:"supplier-quotes"}).tab).toBe("supplier-quotes");
  });
  it("does not let an absent or stale marker quiet a manual product review; preserves final quotation stage",()=>{
    expect(hasPassiveProductRouting(held)).toBe(true);expect(hasPassiveProductRouting({...held,id:"another"})).toBe(false);
    expect(enquiryNextStep({...step,passiveProducts:true}).action).toBe("View product details");
    expect(enquiryNextStep(step).action).toBe("Review products");
    expect(businessStageLabel("NEEDS_REVIEW",null,true)).toBe("Product details recorded");
    expect(businessStageLabel("NEEDS_REVIEW",null,false)).toBe("Needs attention");
    expect(businessStageLabel("NEEDS_REVIEW",{status:"SENT"},true)).toBe("Quotation sent");
  });
  it("dashboard counts only validated passive markers, not manual or malformed records; operational rows still appear",async()=>{
    db.enquiry.count.mockResolvedValue(3);db.enquiryItem.count.mockResolvedValue(3);
    db.enquiry.findMany.mockResolvedValue([held,{...held,id:"bad-marker"}]);db.purchaseOrder.count.mockResolvedValue(1);db.commercialFinding.count.mockResolvedValue(2);
    const rows=await attentionRows({} as BusinessOverview);
    expect(rows.map(x=>x.count)).toEqual([2,1,1,2]);expect(rows.map(x=>x.label)).toContain("Delivery risk");
    expect(db.enquiry.findMany).toHaveBeenCalledWith(expect.objectContaining({take:64}));
  });
  it("enquiry list keeps passive cases in All, not Needs attention, without hiding genuine manual records",async()=>{
    const record={...held,customerName:"BuyerA",publicRef:"enq-A",channel:"EMAIL",items:[{description:"Bolt M39"}],_count:{items:1},
      quotations:[], salesOrders:[], Message:null,createdAt:new Date("2026-12-20"),deliveryDate:null};
    db.enquiry.findMany.mockResolvedValue([record,{...record,id:"manual",publicRef:"enq-M",reviewReason:"Manual source check",customerName:"BuyerM"}]);
    const filtered=renderToStaticMarkup(await EnquiriesPage({searchParams:Promise.resolve({filter:"attention"})}));
    expect(filtered).toContain("enq-M");expect(filtered).not.toContain("enq-A");
    const all=renderToStaticMarkup(await EnquiriesPage({searchParams:Promise.resolve({})}));
    expect(all).toContain("enq-M");expect(all).toContain("enq-A");expect(all).toContain("Product details recorded");
  });
  it("observability reports actual owner workload without suppressing independent failures",async()=>{
    db.enquiry.count.mockResolvedValue(2);db.enquiryItem.count.mockResolvedValue(1);
    db.enquiry.findMany.mockResolvedValue([{...held,_count:{items:1}}]);
    db.approval.count.mockResolvedValue(3);db.backgroundJob.count.mockResolvedValueOnce(4).mockResolvedValueOnce(2);
    const html=renderToStaticMarkup(await ObservabilityPage());
    expect(html).toMatch(/Enquiries needing owner review<\/p><p[^>]*>1<\/p>/);
    expect(html).toMatch(/Failed jobs<\/p><p[^>]*>4<\/p>/);
    expect(html).toMatch(/Pending approvals<\/p><p[^>]*>3<\/p>/);
  });
  const fixture = () => {
    const body="Dear team,\nPlease send quote", id="enq-integrity", messageId="msg-0028", contactId="buyer-0028";
    const files=[{id:"image-table",sha256:"a".repeat(64),sizeBytes:4000,structure:"SINGLE_FRAME"},
      {id:"image-companion",sha256:"b".repeat(64),sizeBytes:7100,structure:"UNVERIFIED"}];
    const row={id,status:"NEEDS_REVIEW",reviewReason:attachmentIntegrityDetail,
      extractedJson:JSON.stringify({argusAttachmentIntegrityDiagnostic:{version:1,kind:"ATTACHMENT_INTEGRITY_UNVERIFIED",enquiryId:id,
        contactId,messageId,bodySha256:createHash("sha256").update(body).digest("hex"),files}}),
      classification:"RFQ",channel:"EMAIL",contactId,publicRef:"ENQ-2026-0028",customerName:"Regular buyer",createdAt:new Date("2026-12-20"),
      items:[],_count:{items:0},quotations:[],salesOrders:[],Message:null,deliveryDate:null};
    const source={id,Message:{id:messageId,classification:"RFQ",channel:"EMAIL",direction:"INBOUND",body,bodyRetained:true,
        rawMeta:"{}",fromAddress:"buyer@example.test",processingStatus:"NEEDS_REVIEW"},
      contact:{id:contactId,kind:"CUSTOMER",email:"buyer@example.test"},
      attachments:files.map((file,i)=>({...file,messageId,processingStatus:"NEEDS_REVIEW",
        metadataJson:JSON.stringify({imageReaderState:"OCR_DISABLED",frameCount:i===0?1:null})}))};
    return {row,source};
  };

  it("Dashboard, Enquiries and Observability describe the #0028 integrity fault without counting it as an owner product task",async()=>{
    const {row, source}=fixture();
    const manual={...row,id:"manual",publicRef:"ENQ-MANUAL",reviewReason:"Manual original required",extractedJson:null,customerName:"Manual buyer"};
    const expired={...row,id:"stale",reviewReason:attachmentIntegrityDetail};
    // Absent/invalid selection is not an empty list or an integrity pass.
    const malformed={...row,id:"missing",items:undefined,
      extractedJson:row.extractedJson.replaceAll(row.id,"missing")};
    let valid=true;
    db.enquiry.findMany.mockImplementation(async (args)=>{
      if(args.select?.attachments) return [{...source,Message:{...source.Message,rawMeta:valid?"{}":'{"attachmentFetchIncomplete":true}'}}];
      if(args.take===64) return [row,expired,malformed];
      if(args.take===128) return [row,manual,...currentQuoteCases].filter(c=>!args.where.id||args.where.id.in.includes(c.id));
      return [row,manual];
    });
    db.sourcingPolicy.findFirst.mockResolvedValue({commercialWorkflow:"OWNER_APPROVAL"});
    db.enquiry.count.mockImplementation(async ({where})=>where?.status==="NEEDS_REVIEW"?4:5);
    db.enquiryItem.count.mockResolvedValue(0);db.purchaseOrder.count.mockResolvedValue(1);db.commercialFinding.count.mockResolvedValue(2);
    db.approval.count.mockResolvedValue(3);db.backgroundJob.count.mockResolvedValue(4);
    for(const m of [db.customerQuotation,db.salesOrder,db.sourcingAllocationPlan,db.sourcingEvent,db.sourcingDemand])m.findMany.mockResolvedValue([]);
    // Current owner counters read exact native document/approval bindings, not raw pending counts.
    const currentQuoteCases=Array.from({length:3},(_,i)=>({id:`quote-case-${i}`,publicRef:`QUOTE-${i}`}));
    const quotes=currentQuoteCases.map((c,i)=>({id:`quote-${i}`,enquiryId:c.id,version:1,customerEmail:`buyer${i}@example.test`}));
    const proof="c".repeat(64);
    const settings=currentQuoteCases.flatMap(c=>[
      {key:`procurement.case.v2:${c.id}`,value:JSON.stringify({version:proof,history:[],revision:1,last:"WAITING",lastProof:proof})},
      {key:`procurement.agent.run.v1:${c.id}`,value:JSON.stringify({sourceVersion:proof,engine:"RESPONSES"})},
    ]);
    db.approval.findMany.mockResolvedValue(quotes.map((q,i)=>({id:`approval-${i}`,type:"CUSTOMER_QUOTATION",entityId:q.id,enquiryId:q.enquiryId,contentHash:proof,boundRecipient:q.customerEmail,boundSender:"sales@example.test",boundMailboxRole:"SALES",documentVersion:"v1",enquiry:{archivedAt:null,organizationId:"o"}})));
    db.customerQuotation.findMany.mockImplementation(async args=>args.where.status==="AWAITING_APPROVAL"?quotes:[]);
    db.purchaseOrder.findMany.mockResolvedValue([]);
    db.appSetting.findMany.mockImplementation(async args=>settings.filter(s=>args.where.key.in.includes(s.key)));
    db.sourcingEvent.findMany.mockImplementation(async args=>args.where.type==="PROC_CASE_WAIT_DEPENDENCY"?currentQuoteCases.map(c=>({enquiryId:c.id,payloadJson:JSON.stringify({wakeOn:"OWNER_DECISION_RECORDED"})})):[]);
    db.purchaseOrder.groupBy.mockResolvedValue([]);db.sourcingAllocationPlan.aggregate.mockResolvedValue({_sum:{quotedReduction:0}});
    for(const m of [db.sourcingBatch,db.sourcingMessage,db.sourcingOfferVersion])m.count.mockResolvedValue(0);

    const dashboard=renderToStaticMarkup(await DashboardPage());
    expect(dashboard).toContain(attachmentIntegrityTitle);expect(dashboard).toContain("ENQ-2026-0028");
    expect(dashboard).toMatch(/>3<\/span><span[^>]*><span[^>]*>Enquiries need review/);
    expect(dashboard).toContain("Delivery risk");expect(dashboard).toContain("Integrity checks");
    expect(dashboard).toMatch(/Customer quotations awaiting approval<\/dt><dd[^>]*>3<\/dd>/);
    const overview=renderToStaticMarkup(await ObservabilityPage());
    expect(overview).toMatch(/Enquiries needing owner review<\/p><p[^>]*>3<\/p>/);
    expect(overview).toMatch(/Failed jobs<\/p><p[^>]*>4<\/p>/);
    const filtered=renderToStaticMarkup(await EnquiriesPage({searchParams:Promise.resolve({filter:"attention"})}));
    expect(filtered).toContain("ENQ-MANUAL");expect(filtered).not.toContain("ENQ-2026-0028");
    const inbox=renderToStaticMarkup(await EnquiriesPage({searchParams:Promise.resolve({})}));
    expect(inbox).toContain("ENQ-2026-0028");expect(inbox).toContain(attachmentIntegrityTitle);

    valid=false; // Same durable record, but a genuine transport failure must not go quiet.
    const changed=renderToStaticMarkup(await ObservabilityPage());
    expect(changed).toMatch(/Enquiries needing owner review<\/p><p[^>]*>4<\/p>/);
    const changedFiltered=renderToStaticMarkup(await EnquiriesPage({searchParams:Promise.resolve({filter:"attention"})}));
    expect(changedFiltered).toContain("ENQ-2026-0028");expect(changedFiltered).not.toContain(attachmentIntegrityTitle);
  });
});