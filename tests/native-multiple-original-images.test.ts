import {createHash,randomUUID} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
type Product=readonly [string,string,string];
const make=async(rows:readonly Product[])=>{
 const content=[["Line","Description","Qty","Unit"],...rows.map((r,i)=>[String(i+1),...r])];
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="#fff"/><g fill="#111" font-family="Arial" font-size="20">'+content.map((r,i)=>'<text y="'+(40+60*i)+'">'+r.map((v,k)=>'<tspan x="'+[22,98,528,605][k]+'">'+v+'</tspan>').join("")+'</text>').join("")+'</g></svg>';
 return sharp(Buffer.from(svg)).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
};
it("real Gmail adapter and native model tool menu accept only two explicitly requested independent locally verified image tables; overlap and reference remain held",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const productsA=[["Copper Pipe Clamp","34","PCS"],["Rubber Flat Washer","72","PCS"]] as const;
 const productsB=[["Steel Gate Valve","12","PCS"],["Brass Hose Nipple","27","PCS"]] as const;
 const productsDup=[["Copper Pipe Clamp","35","PCS"],["Brass Hose Nipple","27","PCS"]] as const;
 const a=await make(productsA),b=await make(productsB),duplicate=await make(productsDup);
 const names=["schedule-one.jpg","schedule-two.jpg"];
 const blankA=await sharp({create:{width:550,height:220,channels:3,background:"#fff"}}).png().toBuffer(),blankB=await sharp({create:{width:350,height:330,channels:3,background:"#ddd"}}).png().toBuffer();
 const now=Date.now();
 const cases=[{id:"pair",body:"Please quote all items in both attached images.",rows:productsB,second:b,positive:true},
  {id:"duplicate",body:"Please quote all items in both attached images.",rows:productsDup,second:duplicate,positive:false},
  {id:"reference",body:"Please quote the attached images. The second file is for reference only.",rows:productsB,second:b,positive:false},
  {id:"implicit-blank",body:"Hello,\nPlease send quote.\nRegards,\nSender",rows:productsB,second:blankB,positive:false}];
 try{
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_LOCAL_TABLE_OCR_DATA:resolve("eng.traineddata")}))vi.stubEnv(k,v);
 for(const c of cases){
  const org=(await rawDb.organization.create({data:{slug:"native-pair-"+randomUUID(),name:"Pair fixture"}})).id,sales=c.id+"-sales@fixture.invalid",proc=c.id+"-proc@fixture.invalid",buyer=c.id+"-buyer@fixture.invalid",mid="<"+c.id+"@pair.invalid>",token=c.id+"-sales",ptoken=c.id+"-proc";
  const tenant=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},fn);
  const actions:string[]=[],order=["request_read_request","request_inspect_original_attachment","request_inspect_original_attachment", "request_record_case_disposition",...(c.id==="reference"?[]:["request_save_extracted_demand"]),...(c.positive?["request_save_extracted_demand"]:[]),"wait_for_case_event"],unexpected:string[]=[];
  const bytes=[c.id==="implicit-blank"?blankA:a,c.second],expected=[productsA,c.rows],digests=bytes.map(hash);
  const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
   const u=new URL(String(url)),t=new Headers(init?.headers).get("Authorization"),mailbox=t==="Bearer "+token?sales:t==="Bearer "+ptoken?proc:null;
   if(u.origin==="https://gmail.googleapis.com"&&mailbox&&(init?.method??"GET")==="GET"){
    const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
    if(p==="profile")return Response.json({emailAddress:mailbox,historyId:"107"});
    if(p==="messages")return Response.json({messages:mailbox===sales?[{id:c.id}]:[]});
    if(p==="history")return Response.json({historyId:"107",history:[]});
    for(let i=0;i<2;i++)if(p==="messages/"+c.id+"/attachments/"+i&&mailbox===sales)return Response.json({size:bytes[i].length,data:bytes[i].toString("base64url")});
    if(p==="messages/"+c.id&&mailbox===sales)return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...bytes.map((v,i)=>({mimeType:c.id==="implicit-blank"?"image/png":"image/jpeg",filename:c.id==="implicit-blank"?"image00"+(i+1)+".png":names[i],body:{attachmentId:String(i),size:v.length}}))]}});
   }
   if(u.origin==="https://api.openai.com"){try{
    expect(u.pathname).toBe("/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content),phase=actions.length,name=order[phase];
    const byDigest=(i:number)=>f.facts.originalInspections.find((x:{sha256:string})=>x.sha256===digests[i]);
    const args:Record<string,unknown>=name==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:f.events[0].id,caseSourceVersion:f.events[0].version};
    if(phase===1||phase===2){const att=byDigest(phase-1);Object.assign(args,{attachmentId:att.id,sha256:att.sha256});}
    if(phase===3)Object.assign(args,{disposition:"DEMAND",sourceQuote:c.id==="implicit-blank"?"Please send quote.":c.body});
    if(name==="request_save_extracted_demand"){
     expect(q.tools.some((t:{name:string})=>t.name==="request_get_inventory_coverage")).toBe(false);
     const i=phase-4;Object.assign(args,{sourceId:byDigest(i).id,sourceVersion:f.events[0].version,rows:expected[i].map((r,j)=>({sourceLine:j+1,description:r[0],quantityText:r[1],unitText:r[2]}))});
    }
    if(name==="wait_for_case_event"){
     const prev=q.input.filter((x:{type?:string})=>x.type==="function_call_output").at(-1);
     expect(JSON.parse(prev.output).code).toBe(c.positive?"DEMAND_ROWS_STORED":c.id==="reference"?"TRIAGE_ORIGINAL_INSPECTION_REQUIRED":"ORIGINAL_ROW_PROOF_INSUFFICIENT");
     if(c.positive)expect(q.tools.some((t:{name:string})=>t.name==="request_get_inventory_coverage")).toBe(true);
     else expect(q.tools.some((t:{name:string})=>t.name==="request_get_inventory_coverage")).toBe(false);
    }
    expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.push(name);
    return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
   }catch(error){unexpected.push(error instanceof Error?error.message:String(error));throw error;}}
   unexpected.push(u.origin+u.pathname);throw Error("Only local model/Gmail fixtures may run.");
  });
  try{await tenant(async()=>{
   await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
   for(const [role,address,tok] of [["SALES",sales,token],["PROCUREMENT",proc,ptoken]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+c.id,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:tok,EXPIRES_AT:String(now+3600000)}});
   await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowFirstContactTriage:true,allowSalesText:true,allowSalesImages:true,allowSalesDocuments:true,scopedOriginalsAtIntake:true,mailbox:sales,agentFirst:{enabled:true,maxCalls:16,maxUsd:2,governor:false}})}});
   expect(await db.contact.count({where:{email:buyer}})).toBe(0);
   expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
   expect((await runNextJob("gmail-pair",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
   const msg=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:mid},include:{attachments:true}});expect(msg.enquiryId).toBeTruthy();expect(msg.attachments.map(x=>x.sha256).sort()).toEqual([...digests].sort());
   const job=await runNextJob("native-pair",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
   const mem=JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+msg.enquiryId}}})).value);expect(actions,JSON.stringify({case:c.id,last:mem.last,unexpected,history:mem.history.map((h:{action:string;code:string;ok:boolean})=>({action:h.action,code:h.code,ok:h.ok}))})).toEqual(order);
   const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:msg.enquiryId!},orderBy:{lineNo:"asc"}});
   if(c.positive){
    expect(rows).toHaveLength(4);expect(rows.map(x=>x.lineNo)).toEqual([1,2,3,4]);
    for(const [i,d] of digests.entries()){const from=msg.attachments.find(x=>x.sha256===d)!;const each=rows.filter(x=>x.sourceRef?.startsWith("attachment:"+from.id+"#"));expect(each.map(x=>[x.description,x.quantity,x.unit?.toUpperCase()])).toEqual(expected[i].map(x=>[x[0],Number(x[1]),x[2]]));expect(each.every(x=>JSON.parse(x.extractedJson!).raster.sha256===d)).toBe(true);}
    expect(new Set(rows.map(x=>JSON.parse(x.extractedJson!).raster.pairDigest)).size).toBe(1);
   }else expect(rows).toHaveLength(0);
   expect(await db.supplierThread.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(unexpected).toEqual([]);
   expect((await db.contact.findFirst({where:{email:buyer}}))?.kind??"UNKNOWN").toBe("UNKNOWN");
  });}finally{fetchMock.mockRestore();}
 }
 }finally{vi.unstubAllEnvs();}
},210000);
