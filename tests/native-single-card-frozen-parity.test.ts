import {createHash,randomUUID} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {saveAttachmentForOrganization} from "../src/lib/storage";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");

// Preserve the exact generated card/known-buyer body from the original
// integrated-single-card-demand suite, without invoking its retired worker.
it.each(["positive","missing-quantity","spec-conflict"] as const)("native signed Sales named material-card evidence parity: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const title="Hex Bolt M8X18MM SS316 DIN 933",material=mode==="spec-conflict"?"Hex Bolt M9X18MM SS316 DIN 933":title;
 const bytes=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="#fff"/>'+["Material No. MW123 Material List. "+title,"Description: "+material,"Unit: EA","End of material card."].map((line,i)=>'<text x="25" y="'+(68+96*i)+'" fill="#000" font-family="Arial" font-size="40">'+line+'</text>').join("")+'</svg>')).png().toBuffer();
 const body="Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\n"+(mode==="missing-quantity"?"":"Qty: 17 Nos\n")+"Attachment: item-card.png",digest=sha(bytes),filename="item-card.png";
 const org=(await rawDb.organization.create({data:{slug:"single-card-native-"+randomUUID(),name:"Synthetic card fixture"}})).id;
 const sales="sales@native-card.invalid",buyer="known-buyer@native-card.invalid",mid="<"+mode+"@native-card.invalid>",id="card-"+mode,now=Date.now();
 const actions:string[]=[],unexpected:string[]=[];const details:Record<string,unknown>[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_LOCAL_TABLE_OCR_DATA:resolve("eng.traineddata"),ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
  const u=new URL(String(x)),token=new Headers(init?.headers).get("Authorization");
  if(u.origin==="https://gmail.googleapis.com"&&token==="Bearer card-fixture"&&(init?.method??"GET")==="GET"){
   const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
   if(p==="profile")return Response.json({emailAddress:sales,historyId:"100"});if(p==="messages")return Response.json({messages:[{id}]});if(p==="history")return Response.json({historyId:"100",history:[]});
   if(p==="messages/"+id+"/attachments/0")return Response.json({size:bytes.length,data:bytes.toString("base64url")});
   if(p==="messages/"+id)return Response.json({id,threadId:"thread-"+id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(body),data:Buffer.from(body).toString("base64url")}},{mimeType:"image/png",filename,body:{attachmentId:"0",size:bytes.length}}]}});
  }
  if(u.href==="https://api.openai.com/v1/responses"){
   try{const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],att=frame.facts.originalInspections[0];
    const last=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output;
    if(last){const out=JSON.parse(typeof last==="string"?last:last.find((v:{type:string})=>v.type==="input_text").text);details.push({code:out.code,ok:out.ok,refs:out.recordIds??[]});}
    const phase=actions.length;let name=phase===0?"request_read_request":phase===1?"request_inspect_original_attachment":phase===2?"request_record_case_disposition":phase===3?"request_save_extracted_demand":phase===4&&mode!=="missing-quantity"&&details.at(-1)?.code!=="DEMAND_ROWS_STORED"?"request_save_extracted_demand":"wait_for_case_event";
    // If source-bound rows really exist, verify stock through the offered tool.
    if(name==="wait_for_case_event"&&mode==="positive"&&frame.facts.stockRows.some((r:{status:string})=>r.status==="UNCHECKED"))name="request_get_inventory_coverage";
    const args:Record<string,unknown>=name==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:event.id,caseSourceVersion:event.version};
    if(name==="request_inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
    if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following:"});
    if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:phase===3?att.id:event.id,sourceVersion:event.version,rows:[{sourceLine:phase===3?1:3,description:title,quantityText:mode==="missing-quantity"?"":"17",unitText:mode==="missing-quantity"?"EA":"Nos"}]});
    if(name==="request_get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
    expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({mode,name,phase,details,tools:q.tools.map((t:{name:string})=>t.name)})).toBe(true);actions.push(name);
    return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
   }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}
  }
  unexpected.push(u.origin+u.pathname);throw Error("Only fixture provider transport allowed");
 });resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Synthetic buyer"}});await db.user.create({data:{email:randomUUID()+"@fixture.invalid",name:"Owner",role:"OWNER",passwordHash:"unused"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"card-fixture",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"card-fixture",EXPIRES_AT:String(now+3600000)}});
  const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:16,monthlyAed:100,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({...p,agentFirst:{...p.agentFirst,governor:false}})}});
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});expect(await runNextJob("card-intake",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
  const msg=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:mid},include:{attachments:true}});expect(msg.enquiryId).toBeTruthy();expect(msg.body).toBe(body);expect(msg.attachments).toHaveLength(1);expect(msg.attachments[0]).toMatchObject({filename,sha256:digest,sizeBytes:bytes.length});
  expect(await runNextJob("card-native-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
  const memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+msg.enquiryId}})).value),rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:msg.enquiryId!,retiredAt:null}});
  console.log("NATIVE_SINGLE_CARD_RECEIPT "+JSON.stringify({mode,actions,details,history:memory.history.map((h:{code:string;ok:boolean})=>({code:h.code,ok:h.ok})),last:memory.last,rows:rows.map(r=>({description:r.description,quantity:r.quantity,unit:r.unit,source:r.sourceRef,stock:r.inventoryStatus})),sourceSha:digest,unexpected}));
  expect(unexpected).toEqual([]);expect(memory.history.map((h:{code:string})=>h.code)).toContain("ORIGINAL_RASTER_EVIDENCE");expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  if(mode==="positive"){
   expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({description:title,quantity:17,unit:"pcs"});
   expect(JSON.parse(rows[0].extractedJson??"{}").cardDemand).toMatchObject({materialNumber:"MW123",description:title,quantityText:"17",unitText:"Nos",cardUnit:"pcs",sha256:digest,idSourceLine:2,descriptionSourceLine:3,amountSourceLine:4,roleSourceLine:5,method:"DUAL_LOCAL_CLOSED_CARD"});
   expect(memory.history.map((h:{code:string})=>h.code)).toContain("INVENTORY_OBSERVED");expect(rows[0].inventoryCheckedAt).toBeTruthy();expect(JSON.parse(rows[0].matchedStockJson??"{}").coverage).toMatchObject({status:"UNKNOWN",fromStock:null,toSource:null});
   const before=await caseRequestSource(db,org,{enquiryId:msg.enquiryId!,jobId:"",workerId:"",attempt:0});expect(before.data).toBeTruthy();
   const wrong=await saveAttachmentForOrganization(Buffer.alloc(bytes.length),"changed-card.png",org);await db.attachment.update({where:{id:msg.attachments[0].id},data:{storagePath:wrong.storagePath}});
   const changed=await caseRequestSource(db,org,{enquiryId:msg.enquiryId!,jobId:"",workerId:"",attempt:0});expect(changed.data).toBeNull();expect(changed.code).toBe("CURRENT_CARD_ORIGINAL_CHANGED");
   await db.attachment.update({where:{id:msg.attachments[0].id},data:{storagePath:msg.attachments[0].storagePath}});expect((await caseRequestSource(db,org,{enquiryId:msg.enquiryId!,jobId:"",workerId:"",attempt:0})).data).toBeTruthy();
  }else expect(rows).toHaveLength(0);
  const counts=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count()];expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);expect([await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count()]).toEqual(counts);
 });}finally{mock.mockRestore();vi.unstubAllEnvs();}
},120000);
