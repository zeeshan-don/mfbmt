import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { canUseExactGasketRfqLine, currentGasketRfqMembers, currentGasketRfqOptions, gasketRfqHandoffOnly } from "../src/lib/unattended/gasketRfqRouting";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const h=vi.hoisted(()=>({snapshots:vi.fn()}));
vi.mock("../src/lib/unattended/gasketRfqGuard",()=>({currentGasketRfqSnapshots:h.snapshots}));
const flag="requisition_appendix_rfq_handoff_missing";
const line={id:"order-A",enquiryId:"enquiry-A",lineNo:1,description:"Metaflex gasket",category:"Gaskets",quantity:20,unit:"EA",
  missingFields:"[]",reviewStatus:"NEEDS_REVIEW",extractedJson:JSON.stringify({rowReview:{flags:[flag]}})};
const digest=(value:string)=>value.repeat(64);
const frozen=[{lineNo:1,specification:"Verified gasket specification: Series: Fixture",specificationSha256:digest("a"),
  members:[{enquiryItemId:"order-A",evidenceId:"observation-A",rowBindingSha256:digest("b"),evidenceFingerprintSha256:digest("c")}]}];
const now=new Date("2026-01-01T00:00:00.000Z");
function fixture(){
  h.snapshots.mockReset().mockResolvedValue(frozen);
  const find=vi.fn().mockResolvedValue([{id:"observation-A",supplierId:"vendor-A",evidenceJson:JSON.stringify({gasketSkuV1:{version:2,recipient:"quotes@vendor.example.invalid"}})}]);
  const exclusions=vi.fn().mockResolvedValue([]);
  const client={sourcingCandidateEvidence:{findMany:find},excludedContact:{findMany:exclusions}} as unknown as Prisma.TransactionClient;
  return {find,exclusions,client};
}

describe("exact publication to scoped gasket RFQ routing",()=>{
  it("does not relax ordinary readiness; exact typed evidence can cover only the gasket handoff hold",()=>{
    expect(procurementReadiness(line).canRequest).toBe(false);
    expect(gasketRfqHandoffOnly(line)).toBe(true);
    expect(canUseExactGasketRfqLine(line,new Set(["order-B"]))).toBe(false);
    expect(canUseExactGasketRfqLine(line,new Set(["order-A"]))).toBe(true);
    const contradictory={...line,extractedJson:JSON.stringify({rowReview:{reviewed:true,flags:[flag,"different_source_conflict"]}})};
    expect(canUseExactGasketRfqLine(contradictory,new Set(["order-A"]))).toBe(false);
    expect(canUseExactGasketRfqLine({...line,quantity:null},new Set(["order-A"]))).toBe(false);
    expect(canUseExactGasketRfqLine({...line,reviewStatus:"REJECTED"},new Set(["order-A"]))).toBe(false);
  });
  it("only routes the verified observation recipient and exact line",async()=>{
    const f=fixture();
    expect(await currentGasketRfqOptions(f.client,{organizationId:"tenant-A",line,now})).toEqual([
      {supplierId:"vendor-A",email:"quotes@vendor.example.invalid",evidenceIds:["observation-A"]},
    ]);
    expect(f.find).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({
      organizationId:"tenant-A",enquiryId:line.enquiryId,enquiryItemId:line.id,source:"SEARCH",qualified:true,
    })}));
    expect(h.snapshots).toHaveBeenCalledWith(f.client,expect.objectContaining({supplierId:"vendor-A",recipient:"quotes@vendor.example.invalid",
      lines:[{lineNo:1,enquiryItemIds:["order-A"]}]}));
    h.snapshots.mockResolvedValueOnce(null);
    expect(await currentGasketRfqOptions(f.client,{organizationId:"tenant-A",line,now})).toEqual([]);
  });
  it("does not reconsider generic cards, excluded addresses, wrong or stale frozen source",async()=>{
    const f=fixture();
    f.find.mockResolvedValueOnce([{id:"generic",supplierId:"vendor-A",evidenceJson:JSON.stringify({capabilityText:"all gaskets"})}]);
    expect(await currentGasketRfqOptions(f.client,{organizationId:"tenant-A",line,now})).toEqual([]);
    f.find.mockResolvedValueOnce([{id:"old",supplierId:"vendor-A",evidenceJson:JSON.stringify({gasketSkuV1:{version:1,recipient:"quotes@vendor.example.invalid"}})}]);
    expect(await currentGasketRfqOptions(f.client,{organizationId:"tenant-A",line,now})).toEqual([]);
    expect(h.snapshots).not.toHaveBeenCalled();
    f.exclusions.mockResolvedValueOnce([{identifier:"quotes@vendor.example.invalid"}]);
    expect(await currentGasketRfqOptions(f.client,{organizationId:"tenant-A",line,now})).toEqual([]);
    const request={organizationId:"tenant-A",supplierId:"vendor-A",recipient:"quotes@vendor.example.invalid",now,
      lines:[{lineNo:1,enquiryItemIds:["order-A"]}],frozen};
    expect(await currentGasketRfqMembers(f.client,request)).toEqual(new Set(["order-A"]));
    h.snapshots.mockResolvedValueOnce(null);
    expect(await currentGasketRfqMembers(f.client,request)).toBeNull();
    expect(await currentGasketRfqMembers(f.client,{...request,frozen:undefined})).toEqual(new Set());
  });
});
