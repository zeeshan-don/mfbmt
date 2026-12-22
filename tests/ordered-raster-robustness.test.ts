import {afterEach,expect,it,vi} from "vitest";
import path from "node:path";
import {randomUUID} from "node:crypto";
import sharp from "sharp";
import {env} from "../src/lib/env";
import {db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {currentOrderedPngScope,currentUnverifiedOrderedTable} from "../src/lib/workflow/orderedPngTable";
import {discoverEnquiryLines} from "../src/lib/unattended/discovery";
import {JOB_TYPES} from "../src/lib/constants";

const training=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
const original={ocr:env.OCR_PROVIDER,path:env.OCR_LANG_PATH,lang:env.OCR_LANGUAGES};
afterEach(()=>{
  vi.unstubAllEnvs();
  env.OCR_PROVIDER=original.ocr;env.OCR_LANG_PATH=original.path;env.OCR_LANGUAGES=original.lang;
});

const scope=(count=2)=>"Please quote the "+count+" line items in the attached table: materials.png.";
async function make(options:{unit?:string;amount?:string;description?:string}={}){
  const width=700, y2=162;
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="220"><rect width="'+width+'" height="220" fill="#fff"/>'+
    '<g font-family="Arial" font-size="19" fill="#151515">'+
    '<text y="42"><tspan x="24">Line</tspan><tspan x="98">Description</tspan><tspan x="557">Qty</tspan><tspan x="621">Unit</tspan></text>'+
    '<text y="101"><tspan x="26">1</tspan><tspan x="98">M18 x 85 Hex Bolt DIN 933 A4-80</tspan><tspan x="557">26</tspan><tspan x="621">PCS</tspan></text>'+
    '<text y="'+y2+'"><tspan x="26">2</tspan><tspan x="98">'+(options.description??"M12 Hex Nut DIN 934 A4-80")+'</tspan><tspan x="557">'+(options.amount??"60")+'</tspan><tspan x="621">'+(options.unit??"PCS")+'</tspan></text></g></svg>';
  return sharp(Buffer.from(svg)).png().toBuffer();
}

it.skipIf(!training)("isolated ordered image intake holds quality and interpretation uncertainty without inventing rows",()=>runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  expect(process.env.ARGUS_TRANSPORT).toBe("recording");
  expect(env.AI_PROVIDER).toBe("none");
  env.OCR_PROVIDER="auto";env.OCR_LANG_PATH=path.dirname(training!);env.OCR_LANGUAGES="eng";
  vi.stubEnv("ARGUS_ORDERED_TABLE_OCR","true");
  const policy=await db.sourcingPolicy.findFirst();
  if(policy)await db.sourcingPolicy.update({where:{id:policy.id},data:{commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  else await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const from="raster-fixture-"+randomUUID()+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const png=await make();
  const cases=[
    {label:"clear",body:scope(),buffer:png},
    {label:"declared count high",body:scope(3),buffer:png},
    {label:"declared count low",body:scope(1),buffer:png},
    {label:"unknown unit",body:scope(),buffer:await make({unit:"BTLX"})},
    {label:"quantity range",body:scope(),buffer:await make({amount:"6-9"})},
    {label:"two material grades",body:scope(),buffer:await make({description:"M12 Hex Nut DIN 934 A4-80 or A2-70"})},
    {label:"soft focus",body:scope(),buffer:await sharp(png).blur(4.7).png().toBuffer()},
    {label:"cropped final row",body:scope(),buffer:await sharp(png).extract({left:0,top:0,width:700,height:118}).png().toBuffer()},
    {label:"sideways",body:scope(),buffer:await sharp(png).rotate(90).png().toBuffer()},
    {label:"mislabeled JPEG",body:scope(),buffer:await sharp(png).jpeg({quality:90}).toBuffer()},
  ];
  async function tally(){
    const [messages,enquiries,rows,jobs,outbound]=await Promise.all([db.message.count(),db.enquiry.count(),db.enquiryItem.count(),db.backgroundJob.count(),db.outboundMessage.count()]);
    return {messages,enquiries,rows,jobs,outbound};
  }
  const observations=[];
  let uncertainId:string|null=null;
  for(const c of cases){
    const intake={channel:"EMAIL" as const,externalMessageId:randomUUID(),from,subject:"RFQ",body:c.body,attachments:[{filename:"materials.png",buffer:c.buffer}]};
    const created=await ingestInboundMessage(intake);
    for(const type of [JOB_TYPES.INGEST_MESSAGE,JOB_TYPES.EXTRACT_ENQUIRY])
      expect(await runNextJob("image-robustness",{organizationId:"org_mfbmt",types:[type]})).toMatchObject({outcome:"completed"});
    const m=await db.message.findUniqueOrThrow({where:{id:created.messageId}});
    const e=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}},attachments:true}});
    const meta=JSON.parse(e.extractedJson??"{}");
    const jobs=await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:e.id}}});
    const info={label:c.label,rows:e.items.length,ready:e.status,read:e.attachments[0]?.extractionStatus??null,processing:e.attachments[0]?.processingStatus??null,
      proof:!!meta.procurement?.orderedRasterVerification,passive:!!meta.argusOrderedTablePending,jobs,issues:meta.procurement?.issues?.length??0,
      queue:(await getOwnerWorkQueue({limit:150})).items.filter(w=>w.dealKey.includes(e.id)).map(w=>w.kind)};
    observations.push(info);
    if(c.label==="declared count high")uncertainId=e.id;
    if(c.label==="clear"){
      expect(e.items.map(x=>[x.description,x.quantity,x.unit])).toEqual([["M18 x 85 Hex Bolt DIN 933 A4-80",26,"pcs"],["M12 Hex Nut DIN 934 A4-80",60,"pcs"]]);
      expect(info).toMatchObject({proof:true,jobs:1,queue:[]});
      const before=await tally();
      const replay=await ingestInboundMessage(intake);
      expect(replay.messageId).toBe(created.messageId);
      expect(await tally()).toEqual(before);
      expect(await currentOrderedPngScope(e)).toBeTruthy();
      await db.message.update({where:{id:m.id},data:{body:scope(3)}});
      expect(await currentOrderedPngScope(e)).toBeNull();
      const held=await discoverEnquiryLines(e.id);
      expect(held.lines.map(x=>x.action)).toEqual(["NONE","NONE"]);
    }
  }
  console.log("ordered image robustness observations",JSON.stringify(observations));
  const negatives=observations.filter(x=>x.label!=="clear");
  expect(negatives.map(x=>[x.label,x.rows,x.proof,x.jobs])).toEqual(negatives.map(x=>[x.label,0,false,0]));
  for(const label of ["declared count high","declared count low","unknown unit","quantity range","two material grades"]){
    expect(observations.find(x=>x.label===label)).toMatchObject({queue:[],passive:true,ready:"NEEDS_REVIEW"});
  }
  const mislabeled=observations.find(x=>x.label==="mislabeled JPEG");
  expect(mislabeled?.issues).toBeGreaterThan(0);
  expect(mislabeled).toMatchObject({passive:false,queue:["ENQUIRY_REVIEW"]});
  const pending=await db.enquiry.findUniqueOrThrow({where:{id:uncertainId!}});
  expect(await currentUnverifiedOrderedTable(pending,0)).toBe(true);
  const a=await db.attachment.findFirstOrThrow({where:{enquiryId:pending.id}});
  await db.attachment.update({where:{id:a.id},data:{processingStatus:"FAILED"}});
  expect(await currentUnverifiedOrderedTable(pending,0)).toBe(false);
  await db.attachment.update({where:{id:a.id},data:{processingStatus:a.processingStatus}});
  await db.message.update({where:{enquiryId:pending.id},data:{body:scope(4)}});
  expect(await currentUnverifiedOrderedTable(pending,0)).toBe(false);
  expect((await getOwnerWorkQueue({limit:150})).items.some(x=>x.dealKey.includes(pending.id))).toBe(true);
  expect(await db.outboundMessage.count()).toEqual(0);
}),180000);