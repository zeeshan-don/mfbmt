import {exerciseNativeReceiptAudit} from "./acceptance/native-receipt-audit";
import {exerciseNativeQuoteScope} from "./acceptance/native-offer-scope";
import {runSyntheticOwnerCycle,type SimInbound} from "./acceptance/owner-cycle-local";
import SupplierRepliesPage from "@/app/(app)/suppliers/replies/page";
import {webSearchAdapter} from "../src/lib/sourcing/adapters/web";
import {computeAllocationCandidate,releaseAllocationPlan} from "../src/lib/unattended/allocation";
import {startNegotiationRound} from "../src/lib/unattended/replies";
import {it,expect,vi} from "vitest";
import {runUnattendedForEnquiry} from "../src/lib/unattended/orchestrator";
import {lineBlock} from "./fixtures/argus-unattended";
import {writeFileSync} from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {hasPassiveProductRouting} from "../src/lib/workflow/passiveProductRouting";
import {getRecordedTransportMessages} from "../src/lib/unattended/transport";
import {buildPlanPayload} from "../src/lib/unattended/planning";
import {procurementReadiness} from "../src/lib/workflow/procurementReadiness";
import {renderToStaticMarkup} from "react-dom/server";
import EnquiriesPage from "@/app/(app)/enquiries/page";
import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
vi.mock("@/lib/auth",async (original)=>{
  const actual=await original<typeof import("@/lib/auth")>();
  return {...actual,requireOwner:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",id:"mixed-test-viewer",role:"OWNER"}),requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",id:"mixed-test-viewer",role:"OWNER"})};
});
const scenario=process.env.ARGUS_TEST_MIXED_VARIANT??"original";
const receiptRun=scenario==="native-receipt-audit";const scopeRun=receiptRun||scenario==="native-offer-scope";const cycle=scenario==="owner-cycle";
const optionsRun=scenario==="options-mixed";
const domain=(optionsRun||cycle||scopeRun)?"mixed.test":"mixed.example", org="org_mfbmt", sender="buyer@"+domain,sales="sales@"+domain, procurement="procurement@"+domain,supplierAddress="supplier@"+domain, mid="<mixed-one@"+domain+">";
const optionalVendor="catalog@options-vendor.test",optionalWeb="https://options-vendor.test",optionalPage=optionalWeb+"/products/bolts";
const single=scopeRun||cycle||scenario==="exact-only"||scenario==="single-provisional", materialComplete=scopeRun||cycle||optionsRun||scenario==="material-complete"||scenario==="exact-only";
const sourceSchedule=[
 ["DIN 933 hex bolt M12 x 50 mm full thread grade 8.8 zinc plated",3],
 ["DIN 931 hex bolts M12, metric coarse",25],
 ["Hex bolt M39 x 240 mm carbon steel grade 8.8; overall length: 240 mm; item text: overall length 200 mm",20],
 [(materialComplete?"DIN 933 hex bolt M16 x 70 mm full thread carbon steel grade 8.8 zinc plated":"DIN 933 hex bolt M16 x 70 mm full thread grade 8.8 zinc plated"),scopeRun?2:5],
] as const;
const order=single?[sourceSchedule[3]]:sourceSchedule;
const targetLine=single?1:4;
const body=["Dear Sales Team,","Please quote the following items.","Description","Quantity","Unit",...order.flatMap(([s,n])=>[s,String(n),"EA"]),"Thank you."].join("\n");
it("observes four real mail-worker outcomes without treating an empty review queue as proof of sourcing",async()=>{
 expect(["original","exact-only","single-provisional","material-complete","options-mixed","owner-cycle","native-offer-scope","native-receipt-audit"]).toContain(scenario);
 if(optionsRun){
   const caps={sourceUrl:optionalPage,observedAt:new Date(Date.now()-3000).toISOString(),text:"Industrial bolt range\n"+sourceSchedule[1][0]+" available in various lengths. Options by enquiry."};
   vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
   vi.spyOn(webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Synthetic observed official vendor pages",status:"OK",queries:[],candidates:[{
       adapter:"PUBLIC_WEB",sourceUrl:optionalPage,supplierName:"Options Vendor",title:"Threaded bolt range",retrievedAt:new Date(),evidence:{listingType:"SUPPLIER_SITE",firstPartyListing:caps,
       publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[optionalVendor]:optionalWeb+"/contact"}},contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:optionalWeb+"/contact",emails:[optionalVendor],retrievedAt:caps.observedAt}]}
   }]});
 }
 const now=Date.now(),httpAttempt:string[]=[];const incomingSales:SimInbound[]=[];const incomingReplies:Array<{id:string;from:string;subject:string;body:string;thread:string;parent:string;nativeDate?:number}>=[];const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
 const f=vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
   const auth=new Headers(init?.headers).get("Authorization"),who=auth==="Bearer mixed-sales"?sales:auth==="Bearer mixed-proc"?procurement:null;
   if(!who||url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET")!=="GET"){httpAttempt.push(url.hostname);throw Error("Blocked external attempt");}
   const p=url.pathname.slice("/gmail/v1/users/me/".length);
   if(p==="profile")return Response.json({emailAddress:who,historyId:String(900+(who===procurement?incomingReplies.length:incomingSales.length))});
   if(p==="history"){const added=who===procurement?incomingReplies:incomingSales;return Response.json({historyId:String(900+added.length),history:added.map((m,i)=>({id:String(901+i),messagesAdded:[{message:{id:m.id,labelIds:["INBOX"]}}]}))});}
    if(p==="messages")return Response.json({messages:who===sales?[{id:"fixture-mixed"},...incomingSales.map(m=>({id:m.id}))]:incomingReplies.map(r=>({id:r.id}))});
   if((who===procurement&&p.startsWith("messages/mixed-reply-"))||(who===sales&&p.startsWith("messages/mixed-sales-"))){
      const m=(who===sales?incomingSales:incomingReplies).find(r=>p==="messages/"+r.id);if(!m)throw Error("Unknown synthetic reply");
      return Response.json({id:m.id,threadId:m.thread,internalDate:String("nativeDate" in m && typeof m.nativeDate==="number"?m.nativeDate:Date.now()),labelIds:["INBOX"],payload:{mimeType:"text/plain",
        headers:[{name:"From",value:m.from},{name:"To",value:who},{name:"Subject",value:m.subject},{name:"In-Reply-To",value:m.parent},{name:"Message-ID",value:"<"+m.id+"@mixed.example>"}],body:{data:Buffer.from(m.body).toString("base64url")}}});
    }
    if(p==="messages/fixture-mixed"&&who===sales)return Response.json({id:"fixture-mixed",threadId:"thread-mixed",internalDate:String(now),labelIds:["INBOX"],
      payload:{mimeType:"text/plain",headers:[{name:"From",value:sender},{name:"To",value:sales},{name:"Subject",value:"Mixed fasteners request for quotation"},{name:"Message-ID",value:mid}],body:{data:Buffer.from(body).toString("base64url")}}});
   throw Error("Unknown synthetic endpoint "+p);
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    await db.contact.create({data:{email:sender,kind:"CUSTOMER"}});
    const owner=await db.user.create({data:{email:"owner@"+domain,name:"Synthetic owner",role:"OWNER",passwordHash:"unused"}});
    for(const [role,address,token] of [["SALES",sales,"mixed-sales"],["PROCUREMENT",procurement,"mixed-proc"]] as const)
      await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-mixed",sendingEnabled:cycle||role==="PROCUREMENT",grantedScopes:(cycle||role==="PROCUREMENT")?["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
    await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",pausedAt:null,...((cycle||scopeRun)?{resaleMode:true,customerQuotingEnabled:true}:{}),...(optionsRun?{escalationJson:JSON.stringify({allowRecordedSourceOptions:true,allowSourceOptionsDiscovery:true,maxContactsPerLine:1})}:{})}});
    await db.organization.update({where:{id:org},data:{inventoryMode:"STOCK_FIRST"}});
    const loc=await db.inventoryLocation.create({data:{name:"Synthetic depot",code:"LOCAL-MIXED"}});
    for(const [i,sku,onhand] of [[0,"SYN-B12-50",9],[3,"SYN-B16-70",0]] as const){
      if(single&&i!==3)continue;
      const product=await db.product.create({data:{name:sourceSchedule[i][0],sku,category:"Fasteners",unit:"pcs",grade:"8.8",standard:"DIN 933"}});
      await db.inventoryStock.create({data:{productId:product.id,locationId:loc.id,quantityOnHand:onhand,lastUpdatedAt:new Date(now)}});
    }
    if(materialComplete)await db.pricingRule.create({data:{scope:"GLOBAL",type:"PERCENT_MARKUP",value:20,isActive:true}});
    const supplier=await db.supplier.create({data:{name:"Synthetic verified candidate",email:supplierAddress,status:"ACTIVE"}});
    await db.supplierProduct.create({data:{supplierId:supplier.id,title:sourceSchedule[3][0]}});
    if(optionsRun)await db.supplier.create({data:{name:"Synthetic Options Vendor",email:optionalVendor,domain:"options-vendor.test",website:optionalWeb,status:"ACTIVE",identityStatus:"VERIFIED"}});
    const sync=await syncEmailIntake({trigger:"poll"});expect(sync).toMatchObject({ok:true,processed:1});
    const jobs:unknown[]=[];
    for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const){
      const job=await runNextJob("integrated-mixed",{organizationId:org,types:[type]});jobs.push({type,...job});
    }
    const msg=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});
    const e=await db.enquiry.findUniqueOrThrow({where:{id:msg.enquiryId!}});
    const lines=await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}});
    const before=[await db.message.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
    await syncEmailIntake({trigger:"poll"});
    const after=[await db.message.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
    const q=await getOwnerWorkQueue({limit:80});const notes=await db.notification.findMany({where:{link:"/enquiries/"+e.id}});
    const [allView,attentionView,overviewView,productView]=await Promise.all([
      EnquiriesPage({searchParams:Promise.resolve({})}),EnquiriesPage({searchParams:Promise.resolve({filter:"attention"})}),
      EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"overview"})}),
      EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"products"})})]);
    const [allHtml,attentionHtml,overviewHtml,productsHtml]=[allView,attentionView,overviewView,productView].map(v=>renderToStaticMarkup(v));
    const cta=(s:string)=>[...s.matchAll(/>([^<>]*(?:Review products|Confirm before sourcing|Prepare buyer clarification|Ask the buyer|Confirm product)[^<>]*)</gi)].map(x=>x[1].trim());
    const ui={allListsRecord:allHtml.includes(e.publicRef),attentionListsRecord:attentionHtml.includes(e.publicRef),
      productCTAs:cta(productsHtml),overviewCTAs:cta(overviewHtml),originalsVisible:lines.map(l=>productsHtml.includes(l.description.replaceAll("&","&amp;"))),
      overviewSha:hash(overviewHtml),productsSha:hash(productsHtml),allSha:hash(allHtml),attentionSha:hash(attentionHtml)};
    if(process.env.ARGUS_INTEGRATION_RECEIPT_DIR)for(const [k,v] of [["products",productsHtml],["overview",overviewHtml],["attention",attentionHtml],["all",allHtml]])writeFileSync(path.join(process.env.ARGUS_INTEGRATION_RECEIPT_DIR,"owner-"+k+".html"),v);
    const plan=await buildPlanPayload(e.id);const sends=getRecordedTransportMessages();
    const replyOriginal=sends.find(m=>m.kind==="RFQ_INITIAL"&&m.mailboxRole==="PROCUREMENT"&&m.providerMessageId&&m.to===supplierAddress);
    const replyRuns:unknown[]=[];
    if(receiptRun){const thread=await db.supplierThread.findFirstOrThrow({where:{enquiryId:e.id,supplierId:supplier.id}});expect(replyOriginal?.providerMessageId).toBeTruthy();await exerciseNativeReceiptAudit({id:e.id,lineId:lines[0].id,org,vendor:supplierAddress,description:sourceSchedule[3][0],subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",thread:replyOriginal!.providerThreadId??"scope-thread",parent:replyOriginal!.providerMessageId!,mail:async(m)=>{incomingReplies.push(m);return syncEmailIntake({trigger:"poll"});},wrongSales:async(m)=>{incomingSales.push(m);return syncEmailIntake({trigger:"poll"});}});}
    if(scopeRun&&!receiptRun){const thread=await db.supplierThread.findFirstOrThrow({where:{enquiryId:e.id,supplierId:supplier.id}});expect(replyOriginal?.providerMessageId).toBeTruthy();await exerciseNativeQuoteScope({id:e.id,lineId:lines[0].id,org,vendor:supplierAddress,description:sourceSchedule[3][0],subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",thread:replyOriginal!.providerThreadId??"scope-thread",parent:replyOriginal!.providerMessageId!,repoll:()=>syncEmailIntake({trigger:"poll"}),mail:async(m)=>{incomingReplies.push(m);return syncEmailIntake({trigger:"poll"});}});}
    if(replyOriginal&&!scopeRun){
      const thread=await db.supplierThread.findFirst({where:{enquiryId:e.id,supplierId:supplier.id}});
      if(thread){
        const valid=new Date(Date.now()+14*86400000).toISOString().slice(0,10);
        const text=["Dear Procurement,","Please find our quotation below. Currency: AED. All prices delivered.","Offer validity: "+valid,
          lineBlock({lineNo:targetLine,description:sourceSchedule[3][0],sku:"SYN-B16-70",price:2.5,quantity:5,availability:5,leadText:"2 days",validity:valid}),"Regards","Supplier sales"].join("\n");
        for(const [n,address] of [["wrong","other@unmatched.example"],["valid",supplierAddress]] as const){
          const id="mixed-reply-"+n;
          incomingReplies.push({id,from:address,subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",body:text,thread:replyOriginal.providerThreadId??"fixture-thread",parent:replyOriginal.providerMessageId!});
          const response=await syncEmailIntake({trigger:"poll"});
          const job=await runNextJob("mixed-reply",{organizationId:org,types:["INGEST_MESSAGE"]});
          replyRuns.push({id,response,job});
        }
        const tick=await runUnattendedForEnquiry(e.id);
        replyRuns.push({settlement:tick});
      }
    }
    const optionLedger=optionsRun?await db.outboundMessage.findMany({where:{kind:"SUPPLIER_OPTIONS_REHEARSAL"},select:{id:true,subject:true,body:true,recipient:true,status:true,providerMessageId:true,providerThreadId:true,attempts:true}}):[];
    if(optionsRun&&optionLedger[0]){
       const row=optionLedger[0];incomingReplies.push({id:"mixed-reply-options",from:optionalVendor,subject:"Re: "+row.subject,body:"Available options are 40 mm or 70 mm. These are suggestions only.",thread:row.providerThreadId??"opt-incoming",parent:row.providerMessageId!});
       await syncEmailIntake({trigger:"poll"});await runNextJob("option-reply",{organizationId:org,types:["INGEST_MESSAGE"]});await runUnattendedForEnquiry(e.id);
    }
    const [versions,approvals,po,cq,draftPrincipals,events,outbound,background]=await Promise.all([
      db.sourcingOfferVersion.findMany({where:{enquiryId:e.id},select:{id:true,threadId:true,supplierId:true,enquiryItemId:true,status:true,responseStatus:true,unitPrice:true,currency:true,quantityAvailable:true,leadTimeDays:true,matchStatus:true,eligible:true,exclusionReason:true,priceBasis:true}}),
      db.approval.findMany({where:{enquiryId:e.id},select:{id:true,type:true,status:true}}),db.purchaseOrder.findMany({select:{id:true,status:true}}),db.customerQuotation.findMany({where:{enquiryId:e.id},select:{id:true,status:true}}),
      db.supplierThread.findMany({where:{enquiryId:e.id},select:{id:true,status:true,firstSentAt:true,lastInboundAt:true}}),
      db.sourcingEvent.findMany({where:{enquiryId:e.id},select:{type:true,payloadJson:true}}),
      db.sourcingMessage.findMany({where:{enquiryId:e.id},select:{id:true,kind:true,status:true,recipient:true,mailboxRole:true,error:true}}),
      db.backgroundJob.findMany({select:{type:true,status:true,progress:true,lastError:true}}),
    ]);
    const postQueue=(await getOwnerWorkQueue({limit:80})).items.filter(x=>x.dealKey.includes(e.id)).map(x=>({kind:x.kind,title:x.title}));
    const postNotices=(await db.notification.findMany({where:{link:"/enquiries/"+e.id}})).map(x=>x.type);
    const postOverview=renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"overview"})}));
    const postProducts=renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"products"})}));
    const receiptOfReply=await db.supplierEmailReply.findMany({select:{externalMessageId:true,fromAddress:true,matchingStatus:true,extractionStatus:true,reviewStatus:true,correlationJson:true,supplierQuoteId:true,purchaseOrderId:true}});
    const repliesPage=renderToStaticMarkup(await SupplierRepliesPage({searchParams:Promise.resolve({})}));
    const postUi={referenceOptionsLabel:repliesPage.includes("Supplier options (not an exact quote)"),replyReviewCTAs:repliesPage.includes("Confirm extracted values"),overviewCTAs:cta(postOverview),productCTAs:cta(postProducts),overviewSha:hash(postOverview),productsSha:hash(postProducts)};
    const optionEvidence=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:e.id,source:"OPTIONS_DISCOVERY"},select:{enquiryItemId:true,qualified:true,source:true,supplierId:true,evidenceJson:true}});
    const result={optionLedger,optionEvidence,postQueue,postNotices,postUi,receiptOfReply,replyRuns,versions,approvals,po,cq,draftPrincipals,events,outbound,background,sha:process.env.ARGUS_INTEGRATION_SHA,runAt:new Date().toISOString(),fixture:scenario==="original"?"SYN-MIXED-4":scenario,fixtureHash:hash(body),jobs,ui,
      enquiry:{id:e.id,status:e.status,classified:e.classification,reason:e.reviewReason,passive:hasPassiveProductRouting(e)},
      queue:q.items.filter(x=>x.dealKey.includes(e.id)).map(x=>({kind:x.kind,title:x.title})),notices:notes.map(x=>x.type),
      rows:lines.map(x=>({id:x.id,line:x.lineNo,description:x.description,qty:x.quantity,unit:x.unit,source:x.sourceKey,sourceRow:x.extractedJson,status:x.sourcingStatus,checkedAt:x.inventoryCheckedAt,readiness:procurementReadiness(x),
       spec:x.fastenerSpecJson,review:x.reviewStatus,stock:x.inventoryStatus,fromStock:x.quantityFromStock,toSource:x.quantityToSource,matchedProduct:x.matchedProductId})),
      plan:{sendable:plan.lines,uncovered:plan.uncovered},captured:sends.map(s=>({id:s.providerMessageId,kind:s.kind,role:s.mailboxRole,from:s.from,to:s.to,subject:s.subject,body:s.text,outcome:s.outcome})),externalAttempts:httpAttempt,duplicateBefore:before,duplicateAfter:after};
    if(process.env.ARGUS_INTEGRATION_RECEIPT_DIR)writeFileSync(path.join(process.env.ARGUS_INTEGRATION_RECEIPT_DIR,"mixed-observed.json"),JSON.stringify(result,null,2));
    expect(lines.map(l=>l.quantity)).toEqual(order.map(x=>x[1]));
    if(!single){expect(JSON.parse(lines[2].fastenerSpecJson!).lengthMm).toBeNull();expect(procurementReadiness(lines[2]).canRequest).toBe(false);}
    if(optionsRun){
      const line=lines[1];expect(line.inventoryStatus).toBe("CLARIFY");expect(line.quantityFromStock).toBe(0);expect(line.matchedProductId).toBeNull();
      expect(postUi.referenceOptionsLabel).toBe(true);expect(postUi.replyReviewCTAs).toBe(false);
      expect(optionEvidence.some(r=>r.enquiryItemId===line.id&&!r.qualified)).toBe(true);
      expect(optionLedger).toHaveLength(1);expect(optionLedger[0]).toMatchObject({status:"SENT",recipient:optionalVendor,attempts:1});
      expect(optionLedger[0].body).toContain("Buyer-stated quantity for market research only: 25 EA. This is not a confirmed shortage.");
      expect(receiptOfReply.some(r=>r.fromAddress===optionalVendor&&r.reviewStatus==="DISMISSED"&&r.supplierQuoteId===null&&r.purchaseOrderId===null&&JSON.parse(r.correlationJson??"{}").commerciallyUsable===false)).toBe(true);
      expect(versions.every(v=>v.enquiryItemId!==line.id)).toBe(true);
      expect(getRecordedTransportMessages().filter(r=>r.kind==="SUPPLIER_OPTIONS_REHEARSAL")).toHaveLength(1);
    }
    if(cycle||scenario==="exact-only"){
      expect(postQueue.map(t=>t.kind)).toEqual(["CUSTOMER_QUOTATION"]);
      expect(versions.filter(v=>v.eligible&&v.matchStatus==="EXACT")).toHaveLength(1);expect(cq).toHaveLength(1);
      expect(cq[0].status).toBe("AWAITING_APPROVAL");
      const final=events.find(x=>x.type==="customer_quote.awaiting_approval");expect(JSON.parse(final!.payloadJson)).toMatchObject({recommendedSellingPrice:15,internalPurchasingCost:12.5,recipient:sender,sender:sales,mailboxRole:"SALES"});expect(po).toHaveLength(0);
    }
    if(cycle){await runSyntheticOwnerCycle({id:e.id,quoteId:cq[0].id,owner:owner.id,buyer:sender,sales,mail:async(m)=>{incomingSales.push(m);return syncEmailIntake({trigger:"poll"});}});}
    if(scenario==="single-provisional"){
      expect(plan.lines.find(l=>l.lineNo===targetLine)?.provisionalQuoteFields).toContain("material");
      expect(cq,"unresolved material must never become a final price draft merely because this is the only row").toHaveLength(0);
      expect(versions).toHaveLength(1);expect(versions.every(v=>!v.eligible),"provisional unanswered specification cannot become eligible through a priced supplier reply").toBe(true);
      expect(await db.supplierPriceHistory.count({where:{enquiryId:e.id}})).toBe(0);
      // Adversarial historical state: model the old, already persisted erroneous label.
      // The immutable provisional RFQ remains authoritative even if the current item spec changes later.
      await db.sourcingOfferVersion.update({where:{id:versions[0].id},data:{matchStatus:"EXACT",eligible:true,exclusionReason:null}});
      await db.enquiryItem.update({where:{id:lines[0].id},data:{fastenerSpecJson:null}});
      const recomputed=await computeAllocationCandidate(e.id);
      expect(JSON.parse(recomputed.plan.coverageJson).complete).toBe(false);
      expect((await releaseAllocationPlan({enquiryId:e.id,actorLabel:"historical-negative-control"})).released).toBe(false);
      await db.sourcingPolicy.updateMany({data:{negotiationEnabled:true}});
      const round=await startNegotiationRound(e.id);expect(round.createdMessages).toBe(0);
      if(process.env.ARGUS_INTEGRATION_RECEIPT_DIR)writeFileSync(path.join(process.env.ARGUS_INTEGRATION_RECEIPT_DIR,"historical-scope.json"),JSON.stringify({sourceVersion:versions[0].id,comparisonResult:"not eligible",coverageComplete:false,negotiationCreated:round.createdMessages,approvedQuoteCount:cq.length}));

    }
    if(materialComplete){expect(plan.lines.find(l=>l.lineNo===targetLine)?.provisionalQuoteFields??[]).toEqual([]);}
    expect(after).toEqual(before);expect(httpAttempt).toEqual([]);
    // This test checks faithful intake and observes commercial progress, not full release acceptance.
  });}finally{f.mockRestore();vi.restoreAllMocks();await rawDb.$disconnect();}
},90000);
