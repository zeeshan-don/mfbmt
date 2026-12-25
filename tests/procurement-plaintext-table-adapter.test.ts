import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveBodyDemand,sourceWorklist,readStock} from "../src/lib/procurement/responsesDemand";
import {buildCaseFrame} from "../src/lib/procurement/caseActions";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {getRecordedTransportMessages} from "../src/lib/unattended/transport";
it.skipIf(process.env.ARGUS_PLAINTEXT_TABLE_PROOF!=="1")("binds explicit physical table cells across bounded saves, refusing legacy and headerless evidence",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
 const network=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network")}),org=(await rawDb.organization.create({data:{slug:"table-proof-"+randomUUID(),name:"Synthetic table proof"}})).id;
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const first="Please quote following items.",header="Number Description Unit of Measure Quantity ExternalNote";
 const a="1 Anchor assembly SET 30 ;Item Text: Includes 2 washers per assembly",cont="Material: SS316",b="2 Stud bolt each 20 ;Item Text: Grade: ASTM A193 B7",c="Note: hot-dip galvanize all threads";
 const body=[first,header,a,cont,b,c].join("\n");
 const r1={sourceLine:3,description:"Anchor assembly Includes 2 washers per assembly Material: SS316",quantityText:"30",unitText:"SET"};
 const r2={sourceLine:5,description:"Stud bolt Grade: ASTM A193 B7 Note: hot-dip galvanize all threads",quantityText:"20",unitText:"each"};
 async function fixture(text:string,hasQuotedHistory=false){
  const conversation=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}});
  const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conversation.id,rawText:text,status:"EXTRACTING",classification:"RFQ"}});
  const sourceId="synthetic-"+randomUUID(),src={sourceId,sourceVersion:createHash("sha256").update(text).digest("hex"),body:text,hasQuotedHistory};
  const save=(rows:typeof r1[])=>db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{sourceId,sourceVersion:src.sourceVersion,rows}));
  const cursor=()=>db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null));
  return {e,src,save,cursor};
 }
 const f=await fixture(body);
 expect((await f.cursor()).pendingSourceLines).toEqual([3,5]);
 for(const bad of [{...r1,description:"Anchor assembly Includes washers per assembly Material: SS316"},{...r1,description:r1.description.replace("2 washers","3 washers")},{...r1,description:r1.description.replace("SS316","SS304")},{...r1,quantityText:"2"},{...r1,unitText:"PCS"},{...r1,sourceLine:4},{...r1,description:"1 "+r1.description}]){
  expect((await f.save([bad])).ok).toBe(false);
 }
 expect((await f.cursor()).pendingSourceLines).toEqual([3,5]);
 const put1=await f.save([r1]);expect(put1.ok).toBe(true);expect((await f.cursor()).pendingSourceLines).toEqual([5]);
 expect((await f.save([r1])).recordIds).toEqual(put1.recordIds);expect((await f.cursor()).pendingSourceLines).toEqual([5]);
 expect((await f.save([r2])).ok).toBe(true);expect((await f.cursor()).remainingSourceLineCount).toBe(0);
 const rows=await db.enquiryItem.findMany({where:{enquiryId:f.e.id},orderBy:{lineNo:"asc"}});
 expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({description:r1.description,quantity:30,unit:"set",rawText:a+"\n"+cont});
 expect(JSON.parse(rows[0].extractedJson!).bodyTableProof.sourceLines).toEqual([3,4]);expect(rows[0].sourceRef).toContain("#L3-L4");
 const noHeader=await fixture([first,a,cont,b,c].join("\n"));
 expect((await noHeader.cursor()).remainingSourceLineCount).toBeGreaterThan(0);expect((await noHeader.save([{...r1,sourceLine:2}])).ok).toBe(false);
 const historical=await fixture(body,true);
 expect((await historical.save([r1])).ok).toBe(false);expect((await historical.cursor()).remainingSourceLineCount).toBeGreaterThan(0);
 const legacy=await fixture(body);const old=await db.enquiryItem.create({data:{enquiryId:legacy.e.id,sourceKey:"responses:"+legacy.src.sourceId+":3",lineNo:3,description:"Anchor assembly",quantity:30,unit:"set",rawText:a,sourceRef:"message:"+legacy.src.sourceId+"#L3",extractedJson:JSON.stringify({sourceVersion:legacy.src.sourceVersion,sourceId:legacy.src.sourceId,sourceLine:3}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"}});
 expect((await legacy.cursor()).pendingSourceLines).toEqual([3,5]);expect((await legacy.cursor()).uncheckedLineIds).not.toContain(old.id);expect((await legacy.save([r1])).ok).toBe(false);
 const stock=await db.$transaction(tx=>readStock(tx,org,legacy.e.id,legacy.src,{lineIds:[old.id]}));expect(stock).toMatchObject({ok:false,code:"TABLE_ROW_PROOF_REQUIRED"});

 // A previously "completed" machine state must not reveal old inventory, supplier or commercial actions.
 const address="sales@fixture.invalid",buyer="buyer@fixture.invalid";
 const mailbox=await db.mailboxConnection.create({data:{organizationId:org,status:"CONNECTED",provider:"GMAIL",role:"SALES",address}});
 const contact=await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
 await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowSalesText:true,allowPublicResearch:true,allowCommercialData:true,allowNonbindingRfq:true,mailbox:address,agentFirst:{enabled:true,maxCalls:20,maxUsd:2}})}});
 const cv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID(),contactId:contact.id}});
 const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:cv.id,contactId:contact.id,customerEmail:buyer,rawText:body,status:"SOURCING",classification:"RFQ"}});
 const msg=await db.message.create({data:{conversationId:cv.id,channel:"EMAIL",externalMessageId:randomUUID(),fromAddress:buyer,toAddress:address,subject:"Fixture request",body,bodyHash:createHash("sha256").update(body).digest("hex"),classification:"RFQ",enquiryId:e.id,rawMeta:JSON.stringify({nativeSalesOrigin:{address,provider:"GMAIL",connectionId:mailbox.id}})}});
 const job={enquiryId:e.id,jobId:"fixture",attempt:1,workerId:"fixture"},current=await db.$transaction(tx=>caseRequestSource(tx,org,job));expect(current.data).not.toBeNull();
 const version=current.version;
 await db.enquiryItem.create({data:{enquiryId:e.id,sourceKey:"responses:"+msg.id+":3",lineNo:3,description:"Anchor assembly",rawText:a,quantity:30,unit:"set",sourceRef:"message:"+msg.id+"#L3",extractedJson:JSON.stringify({sourceVersion:version,sourceId:msg.id,sourceLine:3}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"}});
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.run.v1:"+e.id,value:JSON.stringify({sourceVersion:version,phase:"WAITING_SUPPLIER",calls:3,read:true,demand:true,stock:true,researched:true,ranked:"stale",pricedStock:"stale",remainingInputs:0,uncheckedRows:0})}});
 const frame=await db.$transaction(tx=>buildCaseFrame(tx,{tenant:org,enquiry:e.id},job,{revision:0,version,calls:3,charge:0,last:"READY",history:[]}));
 expect(frame).not.toBeNull();expect(frame!.facts.remainingSourceRows).toBe(2);expect(frame!.facts.stockRows).toEqual([]);
 expect(frame!.operations.map(o=>o.spec.name).sort()).toEqual(["read_request","save_extracted_demand"]);
 expect(network).not.toHaveBeenCalled();expect(getRecordedTransportMessages()).toHaveLength(0);
 });}finally{network.mockRestore();await rawDb.$disconnect()}
},120000);
