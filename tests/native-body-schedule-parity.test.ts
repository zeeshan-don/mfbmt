import {expect,it,vi} from "vitest";
import {randomUUID,createHash} from "node:crypto";
import {procurementRequestSourceVersion} from "../src/lib/procurement/requestSourceVersion";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";
import {saveBodyDemand} from "../src/lib/procurement/responsesDemand";

it("proves native Gmail body-table admission and exact physical-row selection, including current HTML and contradictory technical notes, without sending",async()=>{
 const database=new URL(process.env.DATABASE_URL!);expect(database.hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native body recording fixture",slug:"native-body-"+randomUUID()}})).id;
 const sales="sales@native-body.invalid",proc="proc@native-body.invalid",intro="Please quote the following items.";
 const plain=[
 intro,"Description","Quantity","Unit","M12 x 50 hex bolt DIN 933 A2-70","40","PCS","M12 x 50 hex bolt DIN 933 A2-70","4","Pack","Thanks",
 ].join("\n");
 const wrapped=[
 intro,"Number Description Unit of Measure Quantity ExternalNote",
 "1 BOLT;HEX,M24,80MM,CLASS 8.8 each 16 ;Item text:",
 "Overall length: 80 mm; thread length: 35 mm; BOLT,HEXAGONAL M24*70MM",
 "2 WSHR;SPRING WASHER M20 each 23 ;Item text:",
 "Material grade: CL 8.8MATERIAL SPECIFICATION: DIN 127; SPRING WASHER M20GR.8",
 "3 WASHER SET SPHERICAL M14 each 30 ;Item text: 1 EA = 2 PC (WASHER AND SEAT)","Best regards,",
 ].join("\n");
 const html='<p>'+intro+'</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>Steel mounting bracket</td><td>17</td><td>PCS</td></tr><tr><td>Steel mounting bracket</td><td>3</td><td>SET</td></tr></table><p>Thanks,</p>';
 const htmlMismatch='<p>'+intro+'</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>Different product</td><td>999</td><td>PCS</td></tr></table>';
 const largeRows=Array.from({length:27},(_,i)=>[String(782000+i),String(630000+i),["Abrasive sanding pad","Clamp guide bush","Mounting plate"][i%3]+" type N"+(i+1),i===20?"Machined shell with bearing seat and a replaceable outer sleeve, Retain key 7 mm and package label.":i%3===0?"":"Keep drawing mark GT"+i,String(i+1),({9:"Set",13:"EA",15:"ROL",24:"PAC"} as Record<number,string>)[i]??"PC","8500"]);
 const large=[intro,"PR","CODE","DETAILS","ADDITIONAL DETAILS","QTY","UNIT","PLANT",...largeRows.flatMap((r,i)=>i===20?[...r.slice(0,3),"Machined shell with bearing seat and a replaceable outer sleeve,","Retain key 7 mm and package label.",...r.slice(4)]:r),"Thanks,"].join("\n");
 const ambiguous=[intro,"Description","Quantity","Unit","Steel bracket","1,250","PCS","Small washer","40","PCS","Thanks"].join("\n");
 const fixture=[{id:"ambiguous",mime:"text/plain",body:ambiguous},{id:"vertical",mime:"text/plain",body:plain},{id:"wrapped",mime:"text/plain",body:wrapped},{id:"html",mime:"text/html",body:html},{id:"large",mime:"text/plain",body:large},{id:"mismatch",mime:"multipart/alternative",body:htmlMismatch}];
 const bytes=(s:string)=>({data:Buffer.from(s).toString("base64url")});
 const expected=new Map<string,number[]>();const provider:string[]=[],models:string[]=[];const now=Date.now();
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-openai",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  if(url.origin==="https://gmail.googleapis.com"){
   const auth=new Headers(init?.headers).get("Authorization"),role=auth==="Bearer fixture-sales"?"sales":auth==="Bearer fixture-procurement"?"procurement":null;
   expect(role).not.toBeNull();expect(init?.method??"GET").toBe("GET");const path=url.pathname.replace("/gmail/v1/users/me/","");provider.push(role+":"+path);
   if(path==="profile")return Response.json({emailAddress:role==="sales"?sales:proc,historyId:"1000"});
   if(path==="messages")return Response.json({messages:role==="sales"?fixture.map(m=>({id:m.id})):[]});
   const f=fixture.find(m=>path==="messages/"+m.id);if(!f||role!=="sales")throw Error("Unexpected provider fixture read");
   const headers=[{name:"From",value:f.id+"@buyer.invalid"},{name:"To",value:sales},{name:"Subject",value:"Request for quotation "+f.id},{name:"Message-ID",value:"<"+f.id+"@buyer.invalid>"}];
   return Response.json({id:f.id,threadId:f.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:f.mime,headers,...(f.id==="mismatch"?{parts:[{mimeType:"text/plain",body:bytes(intro+"\nSteel washer - 2 PCS")},{mimeType:"text/html",body:bytes(f.body)}]}:{body:bytes(f.body)})}});
  }
  if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),request=frame.events[0];
   const recent=frame.facts.recent as Array<{action:string;ok:boolean}>;
   expect(expected.has(request.id)).toBe(true);
   const seen=(a:string)=>recent.some(v=>v.action===a&&v.ok),next=!seen("read_request")?"read_request":!seen("record_case_disposition")?"record_case_disposition":!seen("save_extracted_demand")||Number(frame.facts.remainingSourceRows)>0?"save_extracted_demand":!seen("get_inventory_coverage")||Number(frame.facts.uncheckedStock)>0?"get_inventory_coverage":"wait";
   const name=next==="wait"?"wait_for_case_event":"request_"+next;
   expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:request.id,caseSourceVersion:request.version};
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
   if(next==="save_extracted_demand"){expect(q.tools.find((t:{name:string})=>t.name===name).parameters.properties.bodyRows).toBeTruthy();Object.assign(args,{sourceId:request.id,bodyRows:expected.get(request.id)!.slice(Math.max(0,expected.get(request.id)!.length-Number(frame.facts.remainingSourceRows||expected.get(request.id)!.length)),Math.max(0,expected.get(request.id)!.length-Number(frame.facts.remainingSourceRows||expected.get(request.id)!.length))+20)});}
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.filter((x:{status:string})=>x.status==="UNCHECKED").slice(0,20).map((x:{lineId:string})=>x.lineId)});
   models.push(request.id+":"+name);return Response.json({id:"fixture-"+models.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+models.length}],usage:{input_tokens:1,output_tokens:1}});
  }
  throw Error("Recording fixture blocked all other network traffic");
 });
 try{
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:20,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  for(const [role,address,token] of [["SALES",sales,"fixture-sales"],["PROCUREMENT",proc,"fixture-procurement"]] as const){await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});}
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:6,failed:0});
  for(let n=0;n<6;n++)expect(await runNextJob("native-verified-gmail",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  const messages=await db.message.findMany({where:{organizationId:org,direction:"INBOUND"},orderBy:{subject:"asc"}});
  const by=(id:string)=>messages.find(m=>m.subject==="Request for quotation "+id)!;expect(messages).toHaveLength(6);
  const idOf=(id:string)=>{const key=by(id).enquiryId;if(!key)throw Error("Expected an admitted test case: "+id);return key;};
  const mismatch=by("mismatch");if(mismatch.enquiryId){const bad=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:mismatch.enquiryId!,jobId:"",workerId:"",attempt:0}));expect(bad.data).toBeNull();}else expect(mismatch.processingStatus).toBe("NEEDS_REVIEW");
  for(const id of ["vertical","wrapped","html","large","ambiguous"]){
   const m=by(id);expect(m.enquiryId,id).toBeTruthy();
   const src=(await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:m.enquiryId!,jobId:"",workerId:"",attempt:0}))).data;
   expect(src,id).not.toBeNull();expect(src!.nativeBodyTableVerified).toBe(id==="html");
   const parsed=parsePlaintextDemandTable(src!.body,{nativeBodyTableVerified:src!.nativeBodyTableVerified});expect(parsed.scope,id).toBe("recognized");expect(parsed.rows).toHaveLength(id==="large"?27:id==="wrapped"?3:2);
   expected.set(src!.sourceId,parsed.rows.map(r=>r.sourceLine));
  }
  for(let n=0;n<(mismatch.enquiryId?6:5);n++)expect(await runNextJob("native-verified-gmail",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
  const vertical=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:idOf("vertical"),retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(vertical.map(r=>[r.quantity,r.unit])).toEqual([[40,"pcs"],[4,"pack"]]);expect(new Set(vertical.map(r=>r.id)).size).toBe(2);
  const wrappedItems=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:idOf("wrapped"),retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(wrappedItems.map(r=>r.quantity)).toEqual([16,23,30]);
  expect(wrappedItems[0].reviewStatus).toBe("NEEDS_REVIEW");expect(wrappedItems[1].reviewStatus).toBe("NEEDS_REVIEW");
  expect(JSON.parse(wrappedItems[0].extractedJson!).rowReview.reasons.join(" ")).toContain("70 mm and 80 mm");
  expect(JSON.parse(wrappedItems[1].extractedJson!).rowReview.reasons.join(" ")).toContain("8.8 and 8");
  expect(JSON.parse(wrappedItems[0].matchedStockJson!).coverage.status).toBe("UNKNOWN");
  expect(JSON.parse(wrappedItems[0].extractedJson!).otherSpecs.source_external_note).toContain("Overall length: 80 mm");
  const htmlItems=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:idOf("html"),retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(htmlItems.map(r=>[r.quantity,r.unit])).toEqual([[17,"pcs"],[3,"set"]]);
  const largeItems=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:idOf("large"),retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(largeItems.map(r=>r.quantity)).toEqual(Array.from({length:27},(_,i)=>i+1));expect(largeItems[15].unit).toBe("rol");expect(largeItems[24].unit).toBe("pac");
  expect(largeItems[20].rawText).toContain("Retain key 7 mm");
  const ambiguousItems=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:idOf("ambiguous"),retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(ambiguousItems.map(r=>[r.quantity,r.unit])).toEqual([[null,"pcs"],[40,"pcs"]]);
  expect(JSON.parse(ambiguousItems[0].extractedJson!).quantityText).toBe("1,250");
  expect(ambiguousItems[0].reviewStatus).toBe("NEEDS_REVIEW");
  expect(JSON.parse(ambiguousItems[0].matchedStockJson!).coverage.status).toBe("UNKNOWN");
  for(const r of [...vertical,...wrappedItems,...htmlItems]){const e=JSON.parse(r.extractedJson!);expect(e.bodyTableProof.rawText).toBe(r.rawText);expect(r.sourceRef).toContain("#L");}
  const verticalSrc=(await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:idOf("vertical"),jobId:"",workerId:"",attempt:0}))).data!;
  const duplicate=await db.$transaction(tx=>saveBodyDemand(tx,org,idOf("vertical"),verticalSrc,{sourceId:verticalSrc.sourceId,bodyRows:expected.get(verticalSrc.sourceId)}));expect(duplicate.recordIds).toEqual(vertical.map(r=>r.id));
  const source=(await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:idOf("wrapped"),jobId:"",workerId:"",attempt:0}))).data!;
  const anchor=expected.get(source.sourceId)![0],oldId=await db.enquiryItem.create({data:{organizationId:org,enquiryId:idOf("wrapped"),lineNo:anchor+1,description:"Previously confirmed source row",quantity:9,unit:"pcs",sourceKey:"responses:"+source.sourceId+":"+(anchor+1),reviewStatus:"CONFIRMED",extractedJson:JSON.stringify({sourceId:source.sourceId,sourceVersion:source.sourceVersion,sourceLine:anchor+1})}});
  const count=await db.enquiryItem.count({where:{organizationId:org,enquiryId:idOf("wrapped")}});
  const held=await db.$transaction(tx=>saveBodyDemand(tx,org,idOf("wrapped"),source,{sourceId:source.sourceId,bodyRows:[anchor]}));
  expect(held.ok).toBe(false);expect(held.data).toMatchObject({held:[{code:"EXISTING_SOURCE_SCOPE_CONFLICT"}]});
  expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:idOf("wrapped")}})).toBe(count);
  expect(await db.enquiryItem.findUnique({where:{id:oldId.id}})).toMatchObject({quantity:9,reviewStatus:"CONFIRMED"});

  // The same retained HTML text is not authority after a table-metadata mutation.
  const original=by("html"),job={enquiryId:original.enquiryId!,jobId:"",workerId:"",attempt:0};
  const originalSrc=await db.$transaction(tx=>caseRequestSource(tx,org,job));
  expect(originalSrc.data?.nativeBodyTableVerified).toBe(true);
  expect(originalSrc.version).toBe(procurementRequestSourceVersion({...original,attachments:[]}));
  const plainSource=by("vertical"),plainProof=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:idOf("vertical"),jobId:"",attempt:0,workerId:""}));
  const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
  expect(plainSource.bodyTablesJson).toBeFalsy();
  const legacyPlain=hash(JSON.stringify([plainSource.id,plainSource.bodyHash,hash(plainSource.subject??""),[],hash(plainSource.rawMeta??"")]));
  expect(plainProof.version).toBe(legacyPlain);expect(procurementRequestSourceVersion({...plainSource,attachments:[]})).toBe(legacyPlain);
  const tables=JSON.parse(original.bodyTablesJson!);tables[0].rows[0].cells[1]="9999";
  await db.message.update({where:{id:original.id},data:{bodyTablesJson:JSON.stringify(tables)}});
  const changed=await db.$transaction(tx=>caseRequestSource(tx,org,job));expect(changed.version).not.toBe(originalSrc.version);expect(changed.data).toBeNull();
  expect(changed.version).toBe(procurementRequestSourceVersion({...original,bodyTablesJson:JSON.stringify(tables),attachments:[]}));
  expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
  expect(provider.some(s=>s.startsWith("sales:messages/"))).toBe(true);expect(models.length).toBeGreaterThanOrEqual(20);
 });
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);
