import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {confirmedParkedManualReceipt,confirmedParkedPublicSupplierReceipt} from "../src/lib/procurement/retiredManualEvidence";
import {readParkedManualSources} from "../src/lib/procurement/retainedManualSourceView";
const h=vi.hoisted(()=>({user:null as null|{id:string;organizationId:string;name:string;role:string}}));
vi.mock("@/lib/auth",()=>({authorize:async()=>h.user}));
vi.mock("@/lib/revalidate",()=>({revalidateOrgPath:()=>{}}));
vi.mock("next/navigation",async original=>({...await original<typeof import("next/navigation")>(),redirect:(url:string)=>{throw Error("REDIRECT:"+url);}}));
import {createManualEnquiryAction,submitSupplierResponseAction} from "../src/app/actions/intake";
const target=async(f:()=>Promise<unknown>)=>{try{await f()}catch(e){if(e instanceof Error&&e.message.startsWith("REDIRECT:"))return new URL(e.message.slice(9),"https://fixture.invalid");throw e;}throw Error("No verified receipt redirect");};
it("actual unsupported manual and token actions retain submitted evidence and return truthful scoped receipt, with no commercial changes",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"retired-action-"+randomUUID(),name:"Fixture owner company"}})).id;
 const f=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No outbound provider traffic")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{email:"owner@manual-action.test",name:"Fixture owner",role:"OWNER",passwordHash:"unused",isActive:true}});
  const supplier=await db.supplier.create({data:{name:"Fixture vendor",email:"vendor@manual-action.test",identityStatus:"VERIFIED",status:"ACTIVE"}});
  const quote=await db.supplierQuote.create({data:{supplierId:supplier.id,token:randomUUID(),status:"SENT",sentAt:new Date(Date.now()-60000),expiresAt:new Date(Date.now()+60000)}});
  const csv=Buffer.from("Description,Qty,Unit\nM6 hex nuts,10,PCS"),manual=new FormData();manual.set("text","Please quote M6 hex nuts - 10 PCS\n");manual.set("customerName","Fixture buyer");manual.set("customerPhone","+971501234567");manual.set("customerEmail","buyer@manual-action.test");manual.append("attachments",new File([csv],"request.csv"));
  expect((await target(()=>createManualEnquiryAction(manual))).pathname).toBe("/login");expect(await db.message.count()).toBe(0);
  h.user={id:owner.id,organizationId:org,name:owner.name,role:"OWNER"};
  const m=await target(()=>createManualEnquiryAction(manual)),mId=m.searchParams.get("retained")!;
  expect(m.pathname).toBe("/enquiries/new");expect(await confirmedParkedManualReceipt(org,owner.id,mId)).toEqual({complete:true});
  expect(await confirmedParkedManualReceipt(org,"not-owner",mId)).toBeNull();
  expect((await target(()=>createManualEnquiryAction(manual))).searchParams.get("retained")).toBe(mId);
  const form=new FormData();form.set("token",quote.token);form.set("unitPrice","1.90");form.set("currency","AED");form.set("priceBasis","DELIVERED");form.set("notes","3 days delivery");
  const p=await target(()=>submitSupplierResponseAction(form)),pId=p.searchParams.get("retained")!;
  expect(p.pathname).toContain("/supplier-response/");expect(p.searchParams.has("submitted")).toBe(false);expect(await confirmedParkedPublicSupplierReceipt(quote.token,pId)).toBe(true);
  expect((await target(()=>submitSupplierResponseAction(form))).searchParams.get("retained")).toBe(pId);
  const view=await readParkedManualSources(org,owner.id);expect(view.map(r=>r.id).sort()).toEqual([mId,pId].sort());
  expect(view.find(r=>r.id===mId)).toMatchObject({body:"Please quote M6 hex nuts - 10 PCS\n",contact:{name:"Fixture buyer",phone:"+971501234567",email:"buyer@manual-action.test"},attachments:[{filename:"request.csv",sha256:createHash("sha256").update(csv).digest("hex")}]});
  expect(JSON.stringify(view)).not.toContain(quote.token);expect(await db.supplierQuote.findUnique({where:{id:quote.id}})).toEqual(quote);
  expect(await db.message.count()).toBe(2);expect(await db.backgroundJob.count()).toBe(0);expect(await db.enquiry.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
 });expect(f).not.toHaveBeenCalled();}finally{h.user=null;f.mockRestore();}
},30000);
