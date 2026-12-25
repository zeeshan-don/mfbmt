import {randomUUID} from "node:crypto";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
const faults=vi.hoisted(()=>({jpegAttempts:0}));
vi.mock("sharp",async(load)=>{const {default:real}=await load<{default:typeof import("sharp")}>();return {default:(...args:Parameters<typeof real>)=>{const image=real(...args);image.jpeg=()=>{faults.jpegAttempts++;throw Error("Synthetic payload preparation fault");};return image;}};});
it("native authenticated original image preparation failure remains visible without releasing pixels or inventing rows",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native visual operational fixture",slug:"vision-fault-"+randomUUID()}})).id,sales=randomUUID()+"@fixture.invalid",buyer=randomUUID()+"@fixture.invalid";
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const box=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:sales}});await db.contact.create({data:{organizationId:org,kind:"CUSTOMER",email:buyer}});await db.user.create({data:{name:"Owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"unused"}});
 await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
 const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:100,research:false,outreach:false})!;
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({...p,agentFirst:{...p.agentFirst,governor:false}})}});
 const png=await sharp({create:{width:480,height:240,channels:3,background:"#fff"}}).png().toBuffer(),body="Please quote the attached items.";
 const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"RFQ",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id},attachments:[{filename:"image001.png",buffer:png}],headers:{From:buyer}});
 const actions:string[]=[];let observed=false;
 vi.stubGlobal("fetch",async(url:RequestInfo|URL,init?:RequestInit)=>{expect(String(url)).toBe("https://api.openai.com/v1/responses");const raw=String(init?.body),q=JSON.parse(raw);expect(q.model).toBe("gpt-6.2-sol");expect(raw).not.toContain("data:image/");
 const f=JSON.parse(q.input.filter((r:{role?:string;content?:string})=>r.role==="user"&&r.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];expect(e.id).toBe(mail.messageId);const a=["read_request","inspect_original_attachment","record_case_disposition","wait"][actions.length],name=a==="wait"?"wait_for_case_event":"request_"+a,args:Record<string,unknown>=a==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
 if(a==="inspect_original_attachment"){const att=f.facts.originalInspections[0];Object.assign(args,{attachmentId:att.id,sha256:att.sha256});}
 if(a==="record_case_disposition"){const prior=q.input.filter((r:{type?:string})=>r.type==="function_call_output").at(-1);observed=JSON.parse(prior.output).code==="ORIGINAL_INSPECTION_UNAVAILABLE";Object.assign(args,{disposition:"INSUFFICIENT",sourceQuote:body});}
 expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.push(a);return Response.json({id:"fixture-"+actions.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+actions.length}],usage:{input_tokens:1,output_tokens:1}});});
 expect((await runNextJob("native-vision-fault",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
 const m=await db.message.findUniqueOrThrow({where:{id:mail.messageId}});expect(m.enquiryId).toBeTruthy();const enq=m.enquiryId!;
 expect((await runNextJob("native-vision-fault",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
 const state=await db.message.findUniqueOrThrow({where:{id:m.id},include:{attachments:true}}),e=await db.enquiry.findUniqueOrThrow({where:{id:enq}}),memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+enq}})).value),owner=(await getOwnerWorkQueue()).items.filter(w=>w.dealKey.includes(enq));
 console.log("NATIVE_VISION_OPERATIONAL "+JSON.stringify({faults:faults.jpegAttempts,actions,observed,sourceStatus:state.processingStatus,reason:state.classificationReason,review:e.reviewReason,owner:owner.map(w=>w.kind),history:memory.history,last:memory.last}));
 expect(faults.jpegAttempts).toBeGreaterThan(0);expect(observed).toBe(true);expect(memory.history).toEqual(expect.arrayContaining([expect.objectContaining({action:"inspect_original_attachment",ok:false,code:"ORIGINAL_INSPECTION_UNAVAILABLE"})]));
 expect(state.processingStatus).toBe("NEEDS_REVIEW");expect(state.body).toBe(body);expect(state.attachments).toHaveLength(1);expect(owner.some(w=>w.kind==="ENQUIRY_REVIEW")).toBe(true);
 expect(await db.enquiryItem.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);
