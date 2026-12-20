import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(()=>({enquiry:{count:vi.fn(),findMany:vi.fn()},enquiryItem:{count:vi.fn()},
  approval:{count:vi.fn()}, backgroundJob:{count:vi.fn()},purchaseOrder:{count:vi.fn()},commercialFinding:{count:vi.fn()}}));
vi.mock("@/lib/db",()=>({db}));
vi.mock("@/lib/auth",()=>({requireOwner:async()=>({organizationTimezone:"Asia/Dubai"}),requirePermission:async()=>({organizationId:"o",organizationTimezone:"Asia/Dubai"})}));
vi.mock("@/lib/integrations/health",()=>({getIntegrationHealth:async()=>[]}));
vi.mock("@/lib/outbound/messages",()=>({recentOutboundMessages:async()=>[]}));
vi.mock("@/app/(app)/observability/outbound-actions",()=>({reconcileOutboundAction:vi.fn()}));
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
  beforeEach(()=>vi.resetAllMocks());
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
});