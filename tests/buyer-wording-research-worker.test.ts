
import { expect,it,vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db,rawDb } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { buildBuyerClarificationDraft } from "../src/lib/enquiries/buyerClarificationDraft";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const email="buyer@wording-fixture.example",sales="sales@wording-fixture.example",procure="procurement@wording-fixture.example";
const org="org_mfbmt",mid="<workspace-wording-fixture@wording-fixture.example>";
const emailBody=["Please quote the following.","","Description","Quantity","Unit","Shellac Bottle","25","pcs",
  "JUTE SACK 100 Kg","100","kg","6 mm Unifix","2","pcs","Thank you"].join("\n");

it("uses same-workspace historical leads after current Gmail source without stock/RFQ or buyer contact",async()=>{
  const now=Date.now(), seen:string[]=[], denied:string[]=[];
  const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
    const token=new Headers(init?.headers).get("Authorization");
    const box=token==="Bearer wording-sales"?sales:token==="Bearer wording-procurement"?procure:null;
    if(!box||url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET").toUpperCase()!=="GET"){
      denied.push(url.origin+url.pathname);throw Error("Synthetic fixture blocks real providers and all sends.");
    }
    const path=url.pathname.slice("/gmail/v1/users/me/".length);seen.push(box+":"+path);
    if(path==="profile")return Response.json({emailAddress:box,historyId:"100"});
    if(path==="messages")return Response.json({messages:box===sales?[{id:"wording-case"}]:[]});
    if(path==="messages/wording-case"&&box===sales)return Response.json({id:"wording-case",threadId:"fixture-original",internalDate:String(now),
      labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:email},{name:"To",value:sales},
        {name:"Subject",value:"Fixture sourcing enquiry"},{name:"Message-ID",value:mid}],
        body:{data:Buffer.from(emailBody).toString("base64url")}}});
    denied.push("unknown mock endpoint");throw Error("Unexpected mock read.");
  });
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    const buyer=await db.contact.create({data:{email,kind:"CUSTOMER"}});
    for(const [role,address,token] of [["SALES",sales,"wording-sales"],["PROCUREMENT",procure,"wording-procurement"]] as const){
      await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",
        config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
        secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
    }
    const pause=new Date(now-1000);
    await db.sourcingPolicy.create({data:{organizationId:org,pausedAt:pause,outreachEnabled:false}});
    const poll=await syncEmailIntake({trigger:"poll"});
    expect(poll).toMatchObject({ok:true,processed:1,failed:0});
    for(const type of [JOB_TYPES.INGEST_MESSAGE,JOB_TYPES.EXTRACT_ENQUIRY] as const)
      expect(await runNextJob("wording-local-fixture",{organizationId:org,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
    const message=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});
    const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:message.enquiryId!}});
    const lines=await db.enquiryItem.findMany({where:{enquiryId:enquiry.id,retiredAt:null},orderBy:{lineNo:"asc"}});
    const tracked=lines.find(x=>x.description==="Shellac Bottle")!, sack=lines.find(x=>/^JUTE SACK/i.test(x.description))!;
    expect(tracked).toMatchObject({description:"Shellac Bottle",quantity:25,unit:"pcs"});
    expect(procurementReadiness(tracked).canRequest).toBe(false);
    const supplier=await db.supplier.create({data:{name:"Recorded Finish Supplies",email:"catalogue@wording-fixture.example",status:"ACTIVE"}});
    const inactive=await db.supplier.create({data:{name:"Inactive Lead",email:"inactive@wording-fixture.example",status:"INACTIVE"}});
    await db.supplierProduct.createMany({data:[
      {supplierId:supplier.id,title:"Shellac Bottle named variant"},
      {supplierId:inactive.id,title:"Shellac Bottle archived supplier"},
      {supplierId:supplier.id,title:"Shellac Bottle demo listing",isDemo:true},
    ]});
    const old=await db.enquiry.create({data:{publicRef:"SYNTH-OLDER-QUOTE",channel:"MANUAL",rawText:"Prior synthetic wording enquiry",status:"CLOSED"}});
    const oldItem=await db.enquiryItem.create({data:{enquiryId:old.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs"}});
    const quote=await db.supplierQuote.create({data:{supplierId:supplier.id,enquiryItemId:oldItem.id,token:"wording-quote-token",
      status:"RESPONDED",expiresAt:new Date(now+86400000)}});
    await db.supplierQuoteItem.create({data:{quoteId:quote.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs",unitPrice:200}});
    await db.product.create({data:{sku:"SYNTH-WORDING-INV",name:"Shellac Bottle inventory variant",category:"Industrial Supplies",unit:"pcs"}});
    const before=await db.outboundMessage.count();
    const first=await discoverEnquiryLines(enquiry.id,{lineIds:[tracked.id,sack.id]});
    expect(first.lines.find(x=>x.enquiryItemId===tracked.id)).toMatchObject({action:"RESEARCH_ONLY",qualified:[],evidenceCount:1});
    expect(first.lines.find(x=>x.enquiryItemId===sack.id)).toMatchObject({action:"CLARIFY",qualified:[]});
    const shellLine=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryItemId:tracked.id}});
    const evidence=JSON.parse(shellLine.resultJson);
    expect(evidence).toMatchObject({action:"RESEARCH_ONLY",qualified:[], research:{
      sourceDescription:"Shellac Bottle",inventoryCatalogueMentions:1,
      leads:[{supplier:"Recorded Finish Supplies",sources:["WORKSPACE_CATALOGUE","PRIOR_WRITTEN_QUOTE"]}],
    }});
    expect(shellLine.resultJson).not.toMatch(/200|@|inactive|demo listing|filled|500 ml/i);
    expect((await buildPlanPayload(enquiry.id)).lines.some(l=>l.enquiryItemId===tracked.id)).toBe(false);
    const draft=buildBuyerClarificationDraft({enquiry,message,buyer,excluded:false,lines});
    expect(draft?.questions.some(q=>q.lineId===tracked.id)??false).toBe(false);
    expect(draft?.questions.some(q=>q.lineId===sack.id)).toBe(true);
    expect(await db.sourcingCandidateEvidence.count({where:{enquiryItemId:tracked.id}})).toBe(0);
    const after=await db.enquiryItem.findUniqueOrThrow({where:{id:tracked.id}});
    expect(after.quantityFromStock).toBe(tracked.quantityFromStock);
    expect(procurementReadiness(after).canRequest).toBe(false);
    expect(await db.sourcingMessage.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(before);
    expect(await db.contact.findUnique({where:{id:buyer.id}})).toMatchObject({email});
    await db.message.update({where:{id:message.id},data:{body:emailBody.replace("25","26")}});
    const stale=await discoverEnquiryLines(enquiry.id,{lineIds:[tracked.id]});
    expect(stale.lines[0]).toMatchObject({action:"CLARIFY",qualified:[]});
    expect(await db.sourcingPolicy.findFirst()).toMatchObject({pausedAt:pause,outreachEnabled:false});
    expect(denied).toEqual([]);
    expect(seen).toContain(sales+":messages/wording-case");
    console.log("BUYER_WORDING_LOCAL_RECEIPT "+JSON.stringify({
      quantities:[tracked.quantity,sack.quantity],research:evidence.research,strictReadiness:procurementReadiness(after).canRequest,
      providerRequests:denied.length,staleRoute:stale.lines[0].action,createdSourcing:0,newOutbound:0,
    }));
  });}finally{fetchMock.mockRestore();await rawDb.$disconnect();}
},90_000);

