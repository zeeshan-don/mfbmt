import {createHash,randomUUID} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {syncEmailIntake} from "../src/lib/email/sync";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {runNextJob} from "../src/lib/workflow/process";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {saveAttachmentForOrganization} from "../src/lib/storage";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
const sha=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const title="Hex Bolt M8X18MM SS316 DIN 933";
const rows=[["M18 x 85 Hex Bolt DIN 933 A4-80",26,"PCS"],["M12 Hex Nut DIN 934 A4-80",60,"PCS"]] as const;
const declare=(n:number)=>"Please quote the "+n+" line items in the attached table: materials.png.";
const cardBody="Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\nQty: 17 Nos\nAttachment: item-card.png";
type Fixture={id:string;body:string;files:{name:string;bytes:Buffer;missing?:boolean}[];positive?:"card"|"table";maybeNoCase?:boolean;card?:boolean;qty?:number;second?:string;amount?:string;unit?:string};
it("native visual source robustness corpus retains exact known card and table, rejects unsafe literal/geometry/transport variants",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const makeCard=async(material:string=title)=>sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="#fff"/>'+["Material No. MW123 Material List. "+title,"Description: "+material,"Unit: EA","End of material card."].map((l,i)=>'<text x="25" y="'+(68+96*i)+'" fill="#000" font-family="Arial" font-size="40">'+l+'</text>').join("")+'</svg>')).png().toBuffer();
 const make=async(second:string=rows[1][0],amount="60",unit="PCS")=>sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="700" height="220"><rect width="700" height="220" fill="#fff"/><g font-family="Arial" font-size="19" fill="#151515"><text y="42"><tspan x="24">Line</tspan><tspan x="98">Description</tspan><tspan x="557">Qty</tspan><tspan x="621">Unit</tspan></text><text y="101"><tspan x="26">1</tspan><tspan x="98">'+rows[0][0]+'</tspan><tspan x="557">26</tspan><tspan x="621">PCS</tspan></text><text y="159"><tspan x="26">2</tspan><tspan x="98">'+second+'</tspan><tspan x="557">'+amount+'</tspan><tspan x="621">'+unit+'</tspan></text></g></svg>')).png().toBuffer();
 const png=await make(),conflictDesc="M12 Hex Nut DIN 934 A4-80 or A2-70",card=await makeCard(),different=await makeCard("Hex Bolt M9X18MM SS316 DIN 933"),cardFile={name:"item-card.png",bytes:card},table=(bytes:Buffer)=>[{name:"materials.png",bytes}];
 const cases:Fixture[]=[
 {id:"table-clear",body:declare(2),files:table(png),positive:"table"},
 {id:"count-high",body:declare(3),files:table(png)},{id:"count-low",body:declare(1),files:table(png)},
 {id:"unknown-unit",body:declare(2),files:table(await make(rows[1][0],"60","BTLX")),unit:"BTLX"},
 {id:"quantity-range",body:declare(2),files:table(await make(rows[1][0],"6-9")),amount:"6-9"},
 {id:"technical-conflict",body:declare(2),files:table(await make(conflictDesc)),second:conflictDesc},
 {id:"soft-focus",body:declare(2),files:table(await sharp(png).blur(4.7).png().toBuffer())},
 {id:"crop-final-row",body:declare(2),files:table(await sharp(png).extract({left:0,top:0,width:700,height:118}).png().toBuffer())},
 {id:"sideways",body:declare(2),files:table(await sharp(png).rotate(90).png().toBuffer())},
 {id:"mislabeled-jpeg",body:declare(2),files:table(await sharp(png).jpeg({quality:90}).toBuffer()),maybeNoCase:true},
 {id:"trailing-bytes",body:declare(2),files:table(Buffer.concat([png,Buffer.from("UNEXPECTED TRAILING CONTENT","ascii")])),maybeNoCase:true},
 {id:"card-positive",body:cardBody,files:[cardFile],positive:"card",card:true,qty:17},
 {id:"card-positive-21",body:cardBody.replace("Qty: 17","Qty: 21"),files:[cardFile],positive:"card",card:true,qty:21},
 {id:"card-missing-quantity",body:cardBody.replace("Qty: 17 Nos\n",""),files:[cardFile],card:true},
 {id:"card-unknown-companion",body:cardBody,files:[cardFile,{name:"extra.png",bytes:different}],card:true,qty:17},
 {id:"card-unmatched-name",body:cardBody,files:[{name:"unmatched.png",bytes:card}],card:true,qty:17},
 {id:"card-spec-conflict",body:cardBody,files:[{name:"item-card.png",bytes:different}],card:true,qty:17},
 {id:"card-corrupt",body:cardBody,files:[{name:"item-card.png",bytes:Buffer.from("Not a PNG payload; image decoding must fail.")}],card:true,qty:17,maybeNoCase:true},
 {id:"card-transport-unavailable",body:cardBody.replace("Qty: 17 Nos\n",""),files:[cardFile,{name:"unavailable.png",bytes:different,missing:true}],card:true,maybeNoCase:true}
 ];
 const org=(await rawDb.organization.create({data:{slug:"native-count-"+randomUUID(),name:"Synthetic declared raster fixture"}})).id,sales="sales@count-fixture.invalid",proc="proc@count-fixture.invalid",buyer="buyer@count-fixture.invalid",now=Date.now();
 const byEvent=new Map<string,Fixture>(),actions=new Map<string,string[]>(),unexpected:string[]=[],returned:unknown[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_LOCAL_TABLE_OCR_DATA:resolve("eng.traineddata"),ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
  const u=new URL(String(x)),token=new Headers(init?.headers).get("Authorization"),box=token==="Bearer count-sales"?sales:token==="Bearer count-proc"?proc:null;
  if(u.origin==="https://gmail.googleapis.com"&&box&&(init?.method??"GET")==="GET"){
   const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");if(p==="profile")return Response.json({emailAddress:box,historyId:"100"});if(p==="messages")return Response.json({messages:box===sales?cases.map(c=>({id:c.id})):[]});if(p==="history")return Response.json({historyId:"100",history:[]});
   const [,id,part,index]=p.split("/"),c=cases.find(c=>c.id===id);if(box===sales&&c){if(part==="attachments"){const f=c.files[Number(index)];if(f?.missing)return new Response("Fixture unavailable",{status:503});if(f)return Response.json({data:f.bytes.toString("base64url"),size:f.bytes.length});}
    if(!part)return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:"<"+c.id+"@count-fixture.invalid>"},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...c.files.map((f,i)=>({mimeType:"image/png",filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});}
  }
  if(u.href==="https://api.openai.com/v1/responses")try{
   const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],c=byEvent.get(event.id)!;expect(c).toBeTruthy();const steps=actions.get(c.id)??[];
   const phase=steps.length,inspectN=c.files.length,att=frame.facts.originalInspections;const complete=att.every((a:{code:string})=>a.code==="ORIGINAL_RASTER_EVIDENCE");const name=phase===0?"request_read_request":c.id==="card-corrupt"&&phase===1&&!q.tools.some((t:{name:string})=>t.name==="request_inspect_original_attachment")?"request_record_case_disposition":phase<=inspectN?"request_inspect_original_attachment":phase===inspectN+1?"request_record_case_disposition":phase===inspectN+2&&complete?"request_save_extracted_demand":phase===inspectN+3&&c.positive?"request_get_inventory_coverage":phase===inspectN+4&&c.positive?"request_schedule_warehouse_recheck":"wait_for_case_event";
   const wait=c.positive&&name==="wait_for_case_event"?frame.waitDependencies.find((v:{wakeOn:string})=>v.wakeOn==="WAREHOUSE_JOB_DUE"):null;
   const args:Record<string,unknown>=name==="wait_for_case_event"?(wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}):{caseEventId:event.id,caseSourceVersion:event.version};
   if(c.positive&&name==="wait_for_case_event")expect(wait).toBeTruthy();
   const attachment=(i:number)=>att.find((v:{sha256:string})=>v.sha256===sha(c.files[i].bytes));
   if(name==="request_inspect_original_attachment")Object.assign(args,{attachmentId:attachment(phase-1).id,sha256:attachment(phase-1).sha256});
   if(name==="request_record_case_disposition")Object.assign(args,{sourceQuote:c.body.split("\n")[0],disposition:complete?"DEMAND":"INSUFFICIENT"});
   if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:attachment(0).id,sourceVersion:event.version,rows:c.card?[{sourceLine:1,description:title,quantityText:c.qty===undefined?"":String(c.qty),unitText:c.qty===undefined?"EA":"Nos"}]:rows.map(([description,n,unitText],i)=>({sourceLine:i+1,description:i===1&&c.second?c.second:description,quantityText:i===1&&c.amount?c.amount:String(n),unitText:i===1&&c.unit?c.unit:unitText}))});
   if(name==="request_get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   expect(q.tools.some((v:{name:string})=>v.name===name),JSON.stringify({case:c.id,phase,name,tools:q.tools.map((v:{name:string})=>v.name),facts:frame.facts})).toBe(true);steps.push(name);actions.set(c.id,steps);
   return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
  }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}
  unexpected.push(u.origin+u.pathname);throw Error("Only fixture network allowed");
 });resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture"}});await db.user.create({data:{email:randomUUID()+"@fixture.invalid",name:"Owner",role:"OWNER",passwordHash:"unused"}});await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"count-sales"],["PROCUREMENT",proc,"count-proc"]] as const)await saveMailboxConnection({role,address,provider:"GMAIL",status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-count",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const p=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:16,monthlyAed:100,research:false,outreach:false})!;await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({...p,agentFirst:{...p.agentFirst,governor:false}})}});
  const poll=await syncEmailIntake({trigger:"poll"});expect(poll.ok).toBe(true);
  for(let i=0;i<cases.length+1;i++){const job=await runNextJob("count-one-poll-intake",{organizationId:org,types:["INGEST_MESSAGE"]});if(!job.ran)break;expect(job.outcome).toBe("completed");}
  const messages=[];for(const c of cases){const m=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:"<"+c.id+"@count-fixture.invalid>"},include:{attachments:true}});expect(m.body).toBe(c.body);if(!m.enquiryId){expect(c.maybeNoCase).toBe(true);expect(m.processingStatus).toBe("NEEDS_REVIEW");}else{expect(m.attachments.map(a=>a.sha256).sort()).toEqual(c.files.filter(f=>!f.missing).map(f=>sha(f.bytes)).sort());byEvent.set(m.id,c);}messages.push({m,c});}
  for(let i=0;i<cases.length+1;i++){const job=await runNextJob("count-one-poll-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});if(!job.ran)break;expect(job.outcome).toBe("completed");}
  for(const {m,c} of messages){if(!m.enquiryId){returned.push({id:c.id,rows:[],heldBeforeCase:true,status:m.processingStatus,originals:m.attachments.map(a=>a.sha256)});continue;}
   const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+m.enquiryId}})).value),items=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:m.enquiryId,retiredAt:null},orderBy:{lineNo:"asc"}});
   returned.push({id:c.id,rows:items.map(r=>[r.description,r.quantity,r.unit]),history:mem.history.map((h:{code:string;ok:boolean})=>[h.code,h.ok]),last:mem.last,status:(await db.message.findUniqueOrThrow({where:{id:m.id}})).processingStatus,owner:(await getOwnerWorkQueue({limit:200})).items.filter(w=>w.dealKey.includes(m.enquiryId!)).map(w=>w.kind),actions:actions.get(c.id)});
   console.log("NATIVE_VISUAL_CASE "+JSON.stringify(returned.at(-1)));
   if(c.positive){expect(items.map(r=>[r.description,r.quantity,r.unit]),JSON.stringify(returned)).toEqual(c.positive==="card"?[[title,c.qty,"pcs"]]:rows.map(r=>[r[0],r[1],r[2].toLowerCase()]));expect(items.every(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status==="UNKNOWN")).toBe(true);expect(mem.last).toBe("WAITING");expect((await getOwnerWorkQueue({limit:100})).items.filter(w=>w.dealKey.includes(m.enquiryId!))).toEqual([]);expect(await db.notification.count({where:{link:"/enquiries/"+m.enquiryId}})).toBe(0);
    if(c.positive==="table"){expect(items.every(r=>{const proof=JSON.parse(r.extractedJson??"{}").raster;return proof.declared?.count===2&&proof.declared.filename==="materials.png"&&proof.sha256===sha(png)&&proof.attachmentId===m.attachments[0].id;})).toBe(true);const wrong=await saveAttachmentForOrganization(Buffer.alloc(png.length),"changed-count-table.png",org);await db.attachment.update({where:{id:m.attachments[0].id},data:{storagePath:wrong.storagePath}});expect((await caseRequestSource(db,org,{enquiryId:m.enquiryId,jobId:"",workerId:"",attempt:0})).code).toBe("CURRENT_DECLARED_RASTER_CHANGED");await db.attachment.update({where:{id:m.attachments[0].id},data:{storagePath:m.attachments[0].storagePath}});expect((await caseRequestSource(db,org,{enquiryId:m.enquiryId,jobId:"",workerId:"",attempt:0})).data).toBeTruthy();}
   }else expect(items).toHaveLength(0);
  }
  console.log("NATIVE_VISUAL_ROBUSTNESS_RECEIPT "+JSON.stringify({returned,unexpected}));expect(unexpected).toEqual([]);expect(await db.enquiryItem.count({where:{organizationId:org,retiredAt:null}})).toBe(4);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  const counts=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);expect([await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()]).toEqual(counts);
 });}finally{mock.mockRestore();vi.unstubAllEnvs();}
},360000);
