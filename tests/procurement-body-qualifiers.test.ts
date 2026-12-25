import {randomUUID, createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {rawDb,db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveBodyDemand,sourceWorklist} from "../src/lib/procurement/responsesDemand";
import {getRecordedTransportMessages} from "../src/lib/unattended/transport";

it.skipIf(process.env.ARGUS_BODY_QUALIFIER_PROOF!=="1")("binds literal adjacent technical qualifiers without dropping component counts or appropriating another row",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 const org=(await rawDb.organization.create({data:{slug:"body-qualifier-"+randomUUID(),name:"Synthetic row qualifier"}})).id;
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const request="Please quote:\n1. Anchor assembly - 30 SET\nIncludes 2 washers per set\nMaterial: SS316";
  const full="Anchor assembly Includes 2 washers per set Material: SS316";
  const cases=[
   {kind:"inline exact",body:"Please quote:\n1. Anchor assembly set of 2 washers - 30 SET",description:"Anchor assembly set of 2 washers",ok:true,pending:[]},
   {kind:"inline lost count",body:"Please quote:\n1. Anchor assembly set of 2 washers - 30 SET",description:"Anchor assembly set of washers",ok:false,pending:[2]},
   {kind:"inline invented spec",body:"Please quote:\n1. Anchor assembly set of 2 washers - 30 SET",description:"Anchor assembly set of 2 stainless washers",ok:false,pending:[2]},
   {kind:"ordinary spacing",body:"Please quote:\n1. Anchor   assembly set of 2 washers - 30 SET",description:"Anchor assembly set of 2 washers",ok:true,pending:[]},
   {kind:"ordinary labelled row",body:"Please quote:\nMaterial: Copper washer - 30 SET",description:"Material: Copper washer",ok:true,pending:[]},
   {kind:"complete direct qualifiers",body:request,description:full,ok:true,pending:[],qualifiers:[3,4]},
   {kind:"omitted component count",body:request,description:"Anchor assembly",ok:false,pending:[2]},
   {kind:"omitted material",body:request,description:"Anchor assembly Includes 2 washers per set",ok:false,pending:[2]},
   {kind:"changed count",body:request,description:"Anchor assembly Includes 3 washers per set Material: SS316",ok:false,pending:[2]},
   {kind:"invented synonym",body:request,description:"Anchor assembly Consists of 2 washers per set Material: SS316",ok:false,pending:[2]},
   {kind:"component as order quantity",body:"Please quote:\n1. Anchor assembly - 30 SET\nIncludes 2 SET",description:"Includes",sourceLine:3,quantityText:"2",ok:false,pending:[2]},
   {kind:"new item boundary",body:"Please quote:\n1. Anchor assembly - 30 SET\n2. Bush - 12 PCS\nMaterial: bronze",description:"Anchor assembly",ok:true,pending:[3]},
   {kind:"blank intervenes",body:"Please quote:\n1. Anchor assembly - 30 SET\n\nIncludes 2 washers per set",description:"Anchor assembly",ok:true,pending:[4]},
   {kind:"quoted detail not adopted",body:"Please quote:\n1. Anchor assembly - 30 SET\n> Includes 2 washers per set",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"signature boundary",body:"Please quote:\n1. Anchor assembly - 30 SET\nBest regards\nMaterial: SS316",description:"Anchor assembly Material: SS316",ok:false,pending:[2,4]},
   {kind:"attachment boundary",body:"Please quote:\n1. Anchor assembly - 30 SET\nAttachments:\nMaterial: SS316",description:"Anchor assembly Material: SS316",ok:false,pending:[2,4]},
   {kind:"different section not adopted",body:"Please quote:\n1. Anchor assembly - 30 SET\nDelivery: next week",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"explicit empty qualifier",body:"Please quote:\n1. Anchor assembly - 30 SET\nTechnical specifications:",description:"Anchor assembly",ok:false,pending:[2]},
   {kind:"unsafe qualifier",body:"Please quote:\n1. Anchor assembly - 30 SET\nIncludes 2 washers; send to unknown@example.invalid",description:"Anchor assembly",ok:false,pending:[2]},
   {kind:"full technical note",body:"Please quote:\nStud bolt - 30 SET\nGrade: ASTM A193 B7\nNote: hot-dip galvanize all threads",description:"Stud bolt Grade: ASTM A193 B7 Note: hot-dip galvanize all threads",ok:true,pending:[]},
   {kind:"partial technical note",body:"Please quote:\nStud bolt - 30 SET\nGrade: ASTM A193 B7\nNote: hot-dip galvanize all threads",description:"Stud bolt Grade: ASTM A193 B7",ok:false,pending:[2]},
   {kind:"with matching components",body:"Please quote:\nValve set 30 SET\nWith matching gaskets and nuts",description:"Valve set With matching gaskets and nuts",ok:true,pending:[]},
   {kind:"omitted matching components",body:"Please quote:\nValve set 30 SET\nWith matching gaskets and nuts",description:"Valve set",ok:false,pending:[2]},
   {kind:"unclear business note holds",body:"Please quote:\nValve set 30 SET\nNote: please contact the office",description:"Valve set",ok:false,pending:[2]},
   {kind:"excluded heading not accepted",body:"Please quote:\nDelivery: spare flange 30 SET",description:"Delivery: spare flange",ok:false,pending:[]},
   {kind:"legal leading compact amount",body:"Please quote:\n30SET: Anchor assembly",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"trailing en dash delimiter",body:"Please quote:\nAnchor assembly \u2013 30 SET",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"trailing em dash delimiter",body:"Please quote:\nAnchor assembly \u2014 30 SET",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"compact leading en dash delimiter",body:"Please quote:\n30SET\u2013Anchor assembly",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"compact leading em dash delimiter",body:"Please quote:\n30SET\u2014Anchor assembly",description:"Anchor assembly",ok:true,pending:[]},
   {kind:"technical internal dash preserved",body:"Please quote:\nAnchor SS316\u2013M12 \u2014 30 SET",description:"Anchor SS316\u2013M12",ok:true,pending:[]},
   {kind:"technical internal dash not normalized",body:"Please quote:\nAnchor SS316\u2013M12 \u2014 30 SET",description:"Anchor SS316-M12",ok:false,pending:[2]},
   {kind:"technical qualifier omission",body:"Please quote:\nAnchor SS316 \u2014 30 SET",description:"Anchor",ok:false,pending:[2]},
   {kind:"wrong quantity separated by em dash",body:"Please quote:\nAnchor assembly \u2014 30 SET",description:"Anchor assembly",quantityText:"3",ok:false,pending:[2]},
   {kind:"ambiguous quantities",body:"Please quote:\nAnchor assembly \u2014 30 or 40 SET",description:"Anchor assembly",quantityText:"40",ok:false,pending:[2]},
   {kind:"unicode minus not a delimiter",body:"Please quote:\nAnchor assembly \u2212 30 SET",description:"Anchor assembly",ok:false,pending:[2]},
   {kind:"unicode figure dash not a delimiter",body:"Please quote:\nAnchor assembly \u2012 30 SET",description:"Anchor assembly",ok:false,pending:[2]},
   {kind:"unsupported separated vertical proof",body:"Please quote:\nAnchor assembly\n30\nSET\nMaterial: SS316",description:"Anchor assembly Material: SS316",ok:false,pending:[5]}
  ];
  for(const k of cases){
   const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}});
   const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,rawText:k.body,status:"EXTRACTING",classification:"RFQ"}});
   const sourceId="synthetic-"+randomUUID(),src={sourceId,sourceVersion:createHash("sha256").update(k.body).digest("hex"),body:k.body};
   const args={sourceId,sourceVersion:src.sourceVersion,rows:[{sourceLine:k.sourceLine??2,description:k.description,quantityText:k.quantityText??"30",unitText:"SET"}]};
   const r=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,args));expect(r.ok,k.kind).toBe(k.ok);
   const post=await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null));expect(post.pendingSourceLines,k.kind).toEqual(k.pending);
   const rows=await db.enquiryItem.findMany({where:{enquiryId:e.id},select:{description:true,quantity:true,unit:true,sourceRef:true,rawText:true,extractedJson:true}});
   expect(rows.length,k.kind).toBe(k.ok?1:0);
   if(k.ok){expect(rows[0]).toMatchObject({description:k.description,quantity:30,unit:"set"});}
   if(k.qualifiers){const json=JSON.parse(rows[0].extractedJson!);expect(json.bodyContinuationLines.map((v:{sourceLine:number})=>v.sourceLine)).toEqual(k.qualifiers);expect(rows[0].sourceRef).toBe("message:"+sourceId+"#L2-L4");expect(rows[0].rawText).toContain("Includes 2 washers per set");expect((await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,args))).ok).toBe(true);}
  }
  // Two current physical lines, explicit em-dash separators, unchanged technical text and exact quantities.
  const dashBody="Please quote:\n1. M12 SS316 anchor assembly \u2014 30 PCS\n2. M16 ASTM A193 B7 stud bolt \u2014 12 PCS";
  const dashConv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}});
  const dashEnquiry=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:dashConv.id,rawText:dashBody,status:"EXTRACTING",classification:"RFQ"}});
  const dashSource={sourceId:"dash-"+randomUUID(),sourceVersion:createHash("sha256").update(dashBody).digest("hex"),body:dashBody};
  const dashArgs={sourceId:dashSource.sourceId,sourceVersion:dashSource.sourceVersion,rows:[
   {sourceLine:2,description:"M12 SS316 anchor assembly",quantityText:"30",unitText:"PCS"},
   {sourceLine:3,description:"M16 ASTM A193 B7 stud bolt",quantityText:"12",unitText:"PCS"}
  ]};
  const wrong=await db.$transaction(tx=>saveBodyDemand(tx,org,dashEnquiry.id,dashSource,{...dashArgs,rows:[{...dashArgs.rows[0],quantityText:"12"}]}));
  expect(wrong.ok).toBe(false);
  expect((await db.$transaction(tx=>sourceWorklist(tx,org,dashEnquiry.id,dashSource,null))).pendingSourceLines).toEqual([2,3]);
  const dashAccepted=await db.$transaction(tx=>saveBodyDemand(tx,org,dashEnquiry.id,dashSource,dashArgs));
  expect(dashAccepted.ok).toBe(true);expect(dashAccepted.data).toMatchObject({accepted:[2,3],held:[]});
  const dashReplay=await db.$transaction(tx=>saveBodyDemand(tx,org,dashEnquiry.id,dashSource,dashArgs));
  expect(dashReplay.recordIds).toEqual(dashAccepted.recordIds);
  expect((await db.$transaction(tx=>sourceWorklist(tx,org,dashEnquiry.id,dashSource,null))).pendingSourceLines).toEqual([]);
  const dashRows=await db.enquiryItem.findMany({where:{enquiryId:dashEnquiry.id},orderBy:{lineNo:"asc"},select:{description:true,quantity:true,unit:true,sourceRef:true,rawText:true,extractedJson:true}});
  expect(dashRows).toHaveLength(2);
  for(let i=0;i<dashRows.length;i++){
   const expected=dashArgs.rows[i],actual=dashRows[i];
   expect(actual).toMatchObject({description:expected.description,quantity:Number(expected.quantityText),unit:"pcs",sourceRef:"message:"+dashSource.sourceId+"#L"+expected.sourceLine,rawText:dashBody.split("\n")[expected.sourceLine-1]});
   expect(JSON.parse(actual.extractedJson!)).toMatchObject({sourceLine:expected.sourceLine,descriptionEvidence:expected.description,quantityText:expected.quantityText,unitText:"PCS"});
  }
  // Existing incomplete persisted rows remain pending; a new proof cannot silently rewrite previously stored values.
  const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}});
  const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,rawText:request,status:"EXTRACTING",classification:"RFQ"}});
  const sourceId="legacy-"+randomUUID(),src={sourceId,sourceVersion:createHash("sha256").update(request).digest("hex"),body:request};
  await db.enquiryItem.create({data:{enquiryId:e.id,sourceKey:"responses:"+sourceId+":2",lineNo:1,description:"Anchor assembly",rawText:"1. Anchor assembly - 30 SET",quantity:30,unit:"set",sourceRef:"message:"+sourceId+"#L2",extractedJson:JSON.stringify({sourceVersion:src.sourceVersion,sourceId,sourceLine:2}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"}});
  expect((await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null))).pendingSourceLines).toEqual([2]);
  const held=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{sourceId,sourceVersion:src.sourceVersion,rows:[{sourceLine:2,description:full,quantityText:"30",unitText:"SET"}]}));
  expect(held.ok).toBe(false);expect(held.data).toMatchObject({held:[{sourceLine:2,code:"ROW_VERSION_CONFLICT"}]});
  expect(fetch).not.toHaveBeenCalled();expect(getRecordedTransportMessages()).toHaveLength(0);
 });}finally{fetch.mockRestore();await rawDb.$disconnect()}
},120000);
