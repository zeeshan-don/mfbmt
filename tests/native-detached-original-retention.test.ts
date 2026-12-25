import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import sharp from "sharp";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {readRetainedUnmatchedSupplierSource} from "../src/lib/procurement/retainedSupplierSourceView";
import {readAttachment} from "../src/lib/storage";
import * as extraction from "../src/lib/ai/supplierExtraction";
const hash=(v:Buffer)=>createHash("sha256").update(v).digest("hex");
it("retains detached text and image quotations with duplicate-looking rows as exact immutable Procurement originals and no orderable lines",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Detached original fixture",slug:"detached-original-"+randomUUID()}})).id,proc="proc@detached.test",sales="sales@detached.test",vendor="vendor@detached-supplier.test",unknown="unknown@other-supplier.test";
 const rows=["No | Description | Qty | Unit | Price","1 | Seal ring | 8 | BOX | 9.60","2 | Seal ring | 8 | BOX | 9.60","3 | Bearing | 12 | PCS | 7.40"];
 const image=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="700" height="170"><rect width="700" height="170" fill="white"/>'+rows.map((r,i)=>'<text x="16" y="'+(28+i*36)+'" font-family="Arial" font-size="18">'+r+'</text>').join("")+'</svg>')).png().toBuffer();
 const text="We are pleased to provide the following quotation.\n"+rows.join("\n")+"\nOn Tuesday:\n> OLD PRODUCT | 1 | 99.99";
 const at=Date.now()-2000;
 const messages=[{id:"detached-text",from:vendor,body:text},{id:"detached-grid",from:vendor,body:"Please find attached our quotation.",file:image},{id:"detached-unknown",from:unknown,body:"Please find attached our quotation.",file:image}];
 const unexpected:string[]=[];const intent=vi.spyOn(extraction,"detectSupplierIntent"),extract=vi.spyOn(extraction,"extractSupplierQuotation");
 const net=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),auth=new Headers(init?.headers).get("Authorization"),isProc=auth==="Bearer detached-proc",isSales=auth==="Bearer detached-sales";
  if(u.hostname==="gmail.googleapis.com"&&(isProc||isSales)){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isProc?proc:sales,historyId:"100"});
   if(u.pathname.endsWith("/history"))return Response.json({historyId:"100",history:[]});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:isProc?messages.map(c=>({id:c.id})):[]});
   const p=messages.find(c=>u.pathname.endsWith("/"+c.id));
   if(p&&isProc)return Response.json({id:p.id,threadId:"thread-"+p.id,internalDate:String(at),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",parts:[{mimeType:"text/plain",body:{data:Buffer.from(p.body).toString("base64url")}},...("file" in p&&p.file?[{mimeType:"image/png",filename:"fixture-quotation.png",body:{size:p.file.length,data:p.file.toString("base64url")}}]:[])],headers:[{name:"From",value:p.from},{name:"To",value:proc},{name:"Subject",value:"Current supplier quotation"},{name:"Message-ID",value:"<"+p.id+"@detached.test>"}]}});
  }unexpected.push(u.hostname);throw Error("No external provider or legacy model is permitted");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@detached.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  const staff=await db.user.create({data:{name:"Staff",email:randomUUID()+"@detached.test",role:"STAFF",isActive:true,passwordHash:"fixture"}});
  const supplier=await db.supplier.create({data:{name:"Known fixture supplier",email:vendor,status:"ACTIVE",identityStatus:"VERIFIED"}});
  for(const [role,address,token] of [["SALES",sales,"detached-sales"],["PROCUREMENT",proc,"detached-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);
  for(const p of messages){
   const receipt=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:"<"+p.id+"@detached.test>"}});expect(receipt).toMatchObject({matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY",supplierQuoteId:null,purchaseOrderId:null});if(p.from===unknown)expect(receipt.supplierId).toBeNull();else expect([null,supplier.id]).toContain(receipt.supplierId);
   const original=await readRetainedUnmatchedSupplierSource(org,owner.id,receipt.id);expect(original?.body).toBe(p.body);expect(await readRetainedUnmatchedSupplierSource(org,staff.id,receipt.id)).toBeNull();
   if("file" in p&&p.file){expect(original?.attachments).toHaveLength(1);expect(original!.attachments[0].sha256).toBe(hash(image));const stored=await db.attachment.findFirstOrThrow({where:{id:original!.attachments[0].id}});expect(await readAttachment(stored.storagePath)).toEqual(image);}
   else{expect(original?.body?.split("\n").filter(s=>/^[12] \| Seal ring/.test(s))).toEqual(rows.slice(1,3));expect(original?.attachments).toHaveLength(0);}
  }
  const before=await db.attachment.findMany({orderBy:{id:"asc"}});await syncEmailIntake({trigger:"poll"});expect(await db.attachment.findMany({orderBy:{id:"asc"}})).toEqual(before);expect(await db.supplierEmailReply.count()).toBe(3);
  expect(await db.message.count()).toBe(3);expect(await db.enquiry.count()+await db.enquiryItem.count()+await db.inventoryStock.count()+await db.supplierOffer.count()+await db.sourcingOfferVersion.count()+await db.salesOrder.count()+await db.purchaseOrder.count()+await db.backgroundJob.count()+await db.outboundMessage.count()+await db.approval.count()).toBe(0);
  console.log("NATIVE_DETACHED_ORIGINAL_RECEIPT "+JSON.stringify({sourceOnly:3,knownAddressOriginals:2,unknownAddressOriginals:1,textDuplicateRows:2,imageOriginalSha:hash(image),modelCalls:0,commercialRows:0,duplicatePreserved:true,noOcr:true}));
 });expect(intent).not.toHaveBeenCalled();expect(extract).not.toHaveBeenCalled();expect(unexpected).toEqual([]);}finally{intent.mockRestore();extract.mockRestore();net.mockRestore();}
},60000);
