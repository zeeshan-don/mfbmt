import {expect,vi} from "vitest";
import {db} from "../../src/lib/db";
import {runWithTenant} from "../../src/lib/tenant";
import {approveAndSendApproval} from "../../src/lib/workflow/approvals";
export async function exerciseNativeOwnerRevision(org:string,id:string,owner:{id:string},approvalId:string){
 const {updateQuotationLinePrice}=await import("../../src/lib/workflow/quotations"),{editNativeQuotePrice}=await import("../../src/lib/procurement/ownerNativeQuoteEdit");
 const q=await db.customerQuotation.findUniqueOrThrow({where:{id},include:{items:true}}),first=q.items[0],old=await db.approval.findUniqueOrThrow({where:{id:approvalId}});
 const input={quotationId:id,itemId:first.id,unitPrice:first.unitPrice!+1,reason:"Owner target selling price",userId:owner.id,actorLabel:"Test owner",expectedVersion:q.version,expectedApprovalHash:old.contentHash!};
 const asOwner=<T>(run:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test",userId:owner.id},run);
 expect((await updateQuotationLinePrice(input)).ok).toBe(false);
 expect((await asOwner(()=>updateQuotationLinePrice({...input,unitPrice:0.01}))).ok).toBe(false);
 const changed=await asOwner(()=>updateQuotationLinePrice(input));expect(changed,JSON.stringify(changed)).toMatchObject({ok:true});
 expect((await asOwner(()=>updateQuotationLinePrice(input))).ok).toBe(false);
 const current=await db.customerQuotation.findUniqueOrThrow({where:{id},include:{items:true}}),pending=await db.approval.findFirstOrThrow({where:{entityId:id,status:"PENDING",documentVersion:"v"+current.version}});
 expect(current.version).toBe(q.version+1);expect(current.internalCostTotal).toBe(q.internalCostTotal);expect(current.total).toBeCloseTo(q.total+first.quantity,2);
 expect((await db.approval.findUniqueOrThrow({where:{id:approvalId}})).status).toBe("INVALIDATED");
 expect((await approveAndSendApproval({approvalId,userId:owner.id,actorLabel:"Test owner"})).ok).toBe(false);
 const validity={quotationId:id,reason:"Shorter verified validity",userId:owner.id,actorLabel:"Test owner",expectedVersion:current.version,expectedApprovalHash:pending.contentHash!,validityDate:new Date(current.validityDate!.valueOf()-Math.min(3600000,Math.floor((current.validityDate!.valueOf()-Date.now())/2)))};
 expect((await asOwner(()=>editNativeQuotePrice({...validity,validityDate:new Date(current.validityDate!.valueOf()+3600000)}))).ok).toBe(false);
 const shortened=await asOwner(()=>editNativeQuotePrice(validity));expect(shortened,JSON.stringify(shortened)).toMatchObject({ok:true});
 const final=await db.customerQuotation.findUniqueOrThrow({where:{id},include:{items:true}});expect(final.version).toBe(q.version+2);expect(final.validityDate).toEqual(validity.validityDate);expect(final.total).toBe(current.total);
 expect((await db.approval.findUniqueOrThrow({where:{id:pending.id}})).status).toBe("INVALIDATED");
 const a=await db.approval.findFirstOrThrow({where:{entityId:id,status:"PENDING",documentVersion:"v"+final.version}});
 const member=await db.user.findUniqueOrThrow({where:{id:owner.id}}),company=await db.organization.findUniqueOrThrow({where:{id:org}});
 const auth=await import("../../src/lib/auth"),mock=vi.spyOn(auth,"requireOwner").mockResolvedValue({id:owner.id,email:member.email,name:member.name,role:"OWNER",permissions:[],organizationId:org,organizationSlug:company.slug,organizationName:company.name,organizationStatus:"ACTIVE",organizationTimezone:"UTC"});
 try{const {GET}=await import("../../src/app/api/approvals/[id]/preview/route"),request=(id:string,format:string)=>GET(new Request(`http://localhost/api/approvals/${id}/preview?format=${format}`),{params:Promise.resolve({id})});expect((await request(old.id,"pdf")).status).toBe(409);expect((await request(pending.id,"email")).status).toBe(409);const email=await request(a.id,"email");expect(email.status).toBe(200);expect(await email.text()).toContain(final.total.toFixed(2));const pdf=await request(a.id,"pdf");expect(pdf.status).toBe(200);expect((await import("../../src/lib/pdf/documents")).bufferHash(Buffer.from(await pdf.arrayBuffer()))).toBe(JSON.parse(a.payloadJson).attachmentSha256);}finally{mock.mockRestore();}
 return {a,final,description:first.description};
}
