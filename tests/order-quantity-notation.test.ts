import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { ambiguousInlineAmountInterpretations, ambiguousInlineOrderQuantities } from "../src/lib/intake/orderQuantityNotation";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runNextJob } from "../src/lib/workflow/process";
import { enqueueJob } from "../src/lib/workflow/jobs";
import { nativeReadingPreview,provisionNativeReading } from "../src/lib/procurement/existingTenantIntakePolicy";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import {inlineAuthoredOrderRows} from "../src/lib/procurement/inlineQuantifiedDemand";

const goods="M12 x 50mm hex bolt DIN 933 A2-70";
async function readEmail(body:string,check:(got:{id:string;messageId:string;wake:()=>Promise<void>})=>Promise<void>,expectedApprovals=0) {
 const nonce=randomUUID(),org=(await rawDb.organization.create({data:{slug:"notation-"+nonce,name:"Notation recording fixture"}})).id,sales="sales@"+nonce+".test",proc="proc@"+nonce+".test",buyer="known@"+nonce+".test",mid="<"+nonce+"@notation.test>",now=Date.now();
 let unexpected=0;
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_CALLS:"40",ARGUS_CASE_GOVERNOR_KEY:"fixture-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(String(input)),token=new Headers(init?.headers).get("Authorization"),address=token==="Bearer notation-sales"?sales:token==="Bearer notation-proc"?proc:null;
  if(u.origin==="https://gmail.googleapis.com"&&address&&(init?.method??"GET")==="GET"){
   const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");if(p==="profile")return Response.json({emailAddress:address,historyId:"107"});if(p==="history")return Response.json({historyId:"107",history:[]});if(p==="messages")return Response.json({messages:address===sales?[{id:nonce}]:[]});
   if(address===sales&&p==="messages/"+nonce)return Response.json({id:nonce,threadId:nonce,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],body:{size:Buffer.byteLength(body),data:Buffer.from(body).toString("base64url")}}});
  }
  if(u.origin==="https://api.openai.com"&&u.pathname==="/v1/responses"){
   const q=JSON.parse(String(init?.body)),menu=q.tools.map((t:{name:string})=>t.name);
   const send=(name:string,args:unknown)=>Response.json({id:"notation-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:4,output_tokens:2}});
   if(menu.includes("escalate_exception"))return send("escalate_exception",{code:"CONTRADICTION_UNRESOLVED"});
   expect(q.model).toBe("gpt-6.2-sol");
   const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];
   const receipts=q.input.filter((v:{type?:string})=>v.type==="function_call_output").map((v:{output:string})=>JSON.parse(v.output));
   const source=receipts.find((v:{code:string})=>v.code==="CURRENT_REQUEST")?.data,cursor=receipts.findLast((v:{ok:boolean;data?:{pendingSourceLines?:number[]}})=>v.ok&&Array.isArray(v.data?.pendingSourceLines))?.data;
   const pick=(name:string,args:Record<string,unknown>={})=>{expect(menu).toContain("request_"+name);return send("request_"+name,{caseEventId:e.id,caseSourceVersion:e.version,...args});};
   if(source&&menu.includes("request_record_case_disposition"))return pick("record_case_disposition",{disposition:"DEMAND",sourceQuote:String(source.body).split(/\r?\n/)[0]});
   if(!source&&menu.includes("request_read_request"))return pick("read_request");
   if(source&&menu.includes("request_save_extracted_demand")&&cursor?.pendingSourceLines.length){
    // Recorded model returns the written literals (not a trusted numeric interpretation).
    const prose=String(source.body).split(/\r?\n/).flatMap((line,i)=>{const m=/^(?:(?:Please|Also) quote) ([\d,.]+) (pcs) (.+)\.$/i.exec(line.trim());return m?[{sourceLine:i+1,description:m[3],quantityText:m[1],unitText:m[2]}]:[]});
    const numbered=String(source.body).split(/\r?\n/).flatMap((line,i)=>{const m=/^\d+[.)]\s+(.+?)\s+-\s+([\d,.]+)\s+(pcs)[.]?$/i.exec(line.trim());return m?[{sourceLine:i+1,description:m[1],quantityText:m[2],unitText:m[3]}]:[]});
    const rows=cursor.pendingSourceLines.map((n:number)=>[...prose,...numbered].find(r=>r.sourceLine===n)).filter(Boolean);
    if(rows.length&&!receipts.some((v:{code:string;ok:boolean})=>v.code==="SOURCE_ROWS_PARTIALLY_BOUND"&&!v.ok))return pick("save_extracted_demand",{sourceId:source.sourceId,sourceVersion:e.version,rows});
   }
   const unchecked=(f.facts.stockRows??[]).filter((l:{status:string})=>l.status==="UNCHECKED").map((l:{lineId:string})=>l.lineId);
   if(unchecked.length&&menu.includes("request_get_inventory_coverage")&&!receipts.some((v:{ok:boolean})=>v.ok===false))return pick("get_inventory_coverage",{lineIds:unchecked});
   return send("wait_for_case_event",{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});
  }
  unexpected++;throw Error("Unknown boundary in local recording fixture");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{email:"owner@"+nonce+".test",name:"Fixture owner",passwordHash:"unused",role:"OWNER",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:500,webSearchEnabled:false})}});
  for(const [role,address,token] of [["SALES",sales,"notation-sales"],["PROCUREMENT",proc,"notation-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+nonce,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({processed:1,failed:0});expect((await runNextJob("notation-ingress",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});expect(m.enquiryId).toBeTruthy();const id=m.enquiryId!;
  expect((await db.enquiry.findUniqueOrThrow({where:{id}})).publicRef).toMatch(/^CASE-/);
  expect((await runNextJob("notation-extract",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  const wake=async()=>{await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"notation-fixture-wake:"+randomUUID()});expect((await runNextJob("notation-retry",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");};
  await check({id,messageId:m.id,wake});
  expect(await db.supplierThread.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(expectedApprovals);expect(unexpected).toBe(0);
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();}
}

describe("scoped inline quantity notation",()=>{
  it.each(["Please quote 1,250 PCS of anchors.","Please quote anchors - 1,250 sets.","Please quote 25,000 kg."] )("requires clarification of an ambiguous quantity: %s",line=>{
    expect(ambiguousInlineOrderQuantities(line)).toHaveLength(1);
  });
  it.each(["Please quote 1,250.00 PCS.","Please quote 1,250,000 PCS.","Please quote 1250 pcs.", "Please quote five anchors for AED 1,250."])("does not flag an already unambiguous amount or non-order price",line=>{
    expect(ambiguousInlineOrderQuantities(line)).toHaveLength(0);
  });
  it("uses consistent grouping only from another explicit non-size order quantity",()=>{
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nWashers – 2,500.00 pcs.")).toHaveLength(0);
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nLength – 2,500.00 mm.")).toHaveLength(1);
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nWashers – 2,500.00 pcs.\nSealant – 12,50 kg.")).toHaveLength(1);
  });
  it("binds both competing interpretations to the original unit without endorsing them", () => {
    const text = "Please quote hex bolts 1,250 pcs.";
    expect(ambiguousInlineAmountInterpretations(text, "pcs")).toEqual([1250, 1.25]);
    expect(ambiguousInlineAmountInterpretations(text, "kg")).toEqual([]);
    expect(ambiguousInlineAmountInterpretations("Please quote hex bolts 1250 pcs.", "pcs")).toEqual([]);
  });
  it("holds both possible numeric readings while preserving exact product and unit in native demand",async()=>{
    await readEmail("Please quote 1,250 pcs "+goods+".",async got=>{
      const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:got.id}});
      expect(line).toMatchObject({reviewStatus:"NEEDS_REVIEW",quantity:null,quantityToSource:0,unit:"pcs",description:goods});
      expect(JSON.parse(line.missingFields)).toContain("Quantity");expect(JSON.parse(line.extractedJson??"{}")).toMatchObject({quantity:null,unit:"pcs",quantityText:"1,250"});
      expect((await db.message.findUniqueOrThrow({where:{id:got.messageId}})).body).toContain("1,250 pcs");
      const evidence=JSON.parse(line.extractedJson??"{}");expect(evidence.rowReview.flags).toContain("governor_ambiguous_order_quantity");expect(evidence.rowReview.reasons.join(" ")).toMatch(/thousands separator/i);
      expect(procurementReadiness(line).canRequest).toBe(false);expect(JSON.parse(line.matchedStockJson!).coverage).toMatchObject({status:"UNKNOWN",fromStock:null,toSource:null});
      expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:got.id}}})).toBe(0);
    });
  },120000);
  it("preserves a real sibling amount and repairs only an exact unconfirmed native machine guess without duplicate rows",async()=>{
    const sibling="M16 DIN 125 stainless steel flat washers";
    await readEmail(`Please quote 1,250 pcs ${goods}.\nAlso quote 27 pcs ${sibling}.`,async got=>{
      const first=await db.enquiryItem.findMany({where:{enquiryId:got.id},orderBy:{lineNo:"asc"}});expect(first).toHaveLength(2);
      expect(first[0]).toMatchObject({quantity:null,quantityToSource:0,unit:"pcs"});expect(first[1]).toMatchObject({quantity:27,unit:"pcs"});
      // Model a pre-fix, exact-key unconfirmed native machine guess with no commercial effects.
      await db.enquiryItem.update({where:{id:first[0].id},data:{quantity:1250,quantityToSource:1250,inventoryCheckedAt:null,matchedStockJson:null,extractedJson:JSON.stringify({...JSON.parse(first[0].extractedJson!),quantity:1250})}});
      await got.wake();
      const after=await db.enquiryItem.findMany({where:{enquiryId:got.id},orderBy:{lineNo:"asc"}});
      expect(after.map(x=>[x.id,x.quantity])).toEqual([[first[0].id,null],[first[1].id,27]]);
      expect(JSON.parse(after[0].extractedJson!).quantityRepair).toMatchObject({beforeQuantity:1250,afterQuantity:null,reason:"AMBIGUOUS_ORDER_QUANTITY"});
      expect(await db.auditLog.count({where:{entityId:first[0].id,action:"procurement.native_ambiguous_quantity_repair"}})).toBe(1);
      await got.wake();expect(await db.enquiryItem.count({where:{enquiryId:got.id}})).toBe(2);
    });
  },120000);
  it("keeps a quantity explicitly confirmed by the owner and never recreates a retired row",async()=>{
    await readEmail("Please quote 1,250 pcs "+goods+".",async got=>{
      const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:got.id}});await db.enquiryItem.update({where:{id:line.id},data:{quantity:412,quantityToSource:412,reviewStatus:"CONFIRMED",specSource:"MANUAL",specConfirmedAt:new Date(),inventoryCheckedAt:null,matchedStockJson:null}});
      await got.wake();const after=await db.enquiryItem.findMany({where:{enquiryId:got.id}});expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({id:line.id,quantity:412,quantityToSource:412,reviewStatus:"CONFIRMED",unit:"pcs"});
      const retiredAt=new Date();await db.enquiryItem.update({where:{id:line.id},data:{retiredAt}});await got.wake();
      expect(await db.enquiryItem.findMany({where:{enquiryId:got.id}})).toEqual([expect.objectContaining({id:line.id,quantity:412,reviewStatus:"CONFIRMED",retiredAt})]);
    });
  },120000);
  it("uses only explicit order amounts, not a product rating, as locale evidence",()=>{
    const rows=inlineAuthoredOrderRows("Please quote 1,250 pcs brackets rated 2,500.00 kg.");
    expect(rows).toEqual([expect.objectContaining({kind:"verified",row:expect.objectContaining({quantityText:"1,250",quantityAmbiguous:true})})]);
    const clear=inlineAuthoredOrderRows("Please quote 1,250 pcs brackets.\nAlso quote 2,500.00 pcs washers.");
    expect(clear?.every(r=>r.kind==="verified"&&!r.row.quantityAmbiguous)).toBe(true);
  });
  it("never repairs a numerical guess after an existing commercial approval",async()=>{
    await readEmail("Please quote 1,250 pcs "+goods+".",async got=>{
      const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:got.id}});
      const approval=await db.approval.create({data:{type:"SUPPLIER_QUOTE_SEND",entityType:"Enquiry",entityId:got.id,enquiryId:got.id,status:"APPROVED"}});
      await db.enquiryItem.update({where:{id:line.id},data:{quantity:1250,quantityToSource:1250,inventoryCheckedAt:null,matchedStockJson:null,extractedJson:JSON.stringify({...JSON.parse(line.extractedJson!),quantity:1250})}});
      await got.wake();
      expect(await db.approval.findUniqueOrThrow({where:{id:approval.id}})).toEqual(approval);
      const after=await db.enquiryItem.findUniqueOrThrow({where:{id:line.id}});expect(after.quantity).toBe(1250);expect(after.matchedStockJson).toBeNull();
      expect(await db.auditLog.count({where:{entityId:line.id,action:"procurement.native_ambiguous_quantity_repair"}})).toBe(0);
    },1);
  },120000);
  it("leaves a stale machine provenance held instead of manufacturing a repair",async()=>{
    await readEmail("Please quote 1,250 pcs "+goods+".",async got=>{
      const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:got.id}});
      await db.enquiryItem.update({where:{id:line.id},data:{quantity:1.25,quantityToSource:1.25,inventoryCheckedAt:null,matchedStockJson:null,extractedJson:JSON.stringify({...JSON.parse(line.extractedJson!),sourceVersion:"0".repeat(64),quantity:1.25})}});
      await got.wake();const after=await db.enquiryItem.findUniqueOrThrow({where:{id:line.id}});expect(after.quantity).toBe(1.25);expect(after.matchedStockJson).toBeNull();expect(await db.enquiryItem.count({where:{enquiryId:got.id}})).toBe(1);
      expect(await db.auditLog.count({where:{entityId:line.id,action:"procurement.native_ambiguous_quantity_repair"}})).toBe(0);
    });
  },120000);
  it("retains exact numbered ambiguity without using technical dimensions as locale",async()=>{
    await readEmail("Please quote:\n1. "+goods+" - 1,250 PCS\n2. M39 bolts 200 mm or 240 mm overall - 25 PCS",async got=>{
      const lines=await db.enquiryItem.findMany({where:{enquiryId:got.id},orderBy:{lineNo:"asc"}});expect(lines.map(r=>r.quantity)).toEqual([null,25]);expect(lines[0].reviewStatus).toBe("NEEDS_REVIEW");expect(JSON.parse(lines[0].extractedJson!).numberedQuantityProof).toMatchObject({quantityText:"1,250",quantityAmbiguous:true});expect(JSON.parse(lines[0].matchedStockJson!).coverage.status).toBe("UNKNOWN");await got.wake();expect(await db.enquiryItem.count({where:{enquiryId:got.id}})).toBe(2);
    });
  },120000);
  it("keeps clear numbered thousands when another exact ordered cell establishes grouping",async()=>{
    await readEmail("Please quote:\n1. "+goods+" - 1,250.00 PCS\n2. M16 DIN 125 stainless steel flat washers - 2,500 PCS",async got=>{
      const lines=await db.enquiryItem.findMany({where:{enquiryId:got.id},orderBy:{lineNo:"asc"}});expect(lines.map(r=>r.quantity)).toEqual([1250,2500]);expect(lines.every(r=>r.reviewStatus==="PENDING")).toBe(true);
    });
  },120000);
  it("does not carry a quoted quantity's ambiguity into a current native quote",async()=>{
    await readEmail("Please quote 25 pcs "+goods+".\n\nOn Monday Buyer wrote:\n> Please quote 1,250 pcs of the previous item.",async got=>{
      const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:got.id}});expect(line).toMatchObject({quantity:25,unit:"pcs",reviewStatus:"PENDING",description:goods});expect(line.extractedJson).not.toContain("governor_ambiguous_order_quantity");expect(await db.enquiryItem.count({where:{enquiryId:got.id}})).toBe(1);
    });
  },120000);
});
