import {afterEach,describe,expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {env} from "../src/lib/env";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import sharp from "sharp";
import {db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestInboundMessage,extractEnquiryById} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {JOB_TYPES} from "../src/lib/constants";
import {orderedTableDeclaration,currentOrderedPngScope} from "../src/lib/workflow/orderedPngTable";
import {discoverEnquiryLines} from "../src/lib/unattended/discovery";

const body="Please quote the 2 line items in the attached table: materials.png.";
describe("explicit orderable table request",()=>{
  it("accepts only a single current count and named PNG request",()=>{
    expect(orderedTableDeclaration(body)).toEqual({count:2,filename:"materials.png"});
    for(const bad of [body+"\nFor reference only.", "Please quote the attached table.",
      body+"\n> Please quote previous items.", "Please quote 200 here. "+body, body.replace("materials.png","notes.pdf")])
      expect(orderedTableDeclaration(bad)).toBeNull();
  });
});

const attachmentName="materials.png";
const dataPath=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
const originalOcr={provider:env.OCR_PROVIDER,path:env.OCR_LANG_PATH,languages:env.OCR_LANGUAGES};
describe.skipIf(!dataPath)("ordered raster via local email worker",()=>{
  afterEach(()=>{vi.unstubAllEnvs();env.OCR_PROVIDER=originalOcr.provider;env.OCR_LANG_PATH=originalOcr.path;env.OCR_LANGUAGES=originalOcr.languages;});
  it.each([false,true])("preserves ordered source cells and holds invalid cases (standard OCR %s)",(stockOcr)=>runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
    expect(new URL(process.env.DATABASE_URL!).hostname).toEqual("127.0.0.1");
    expect(process.env.ARGUS_TRANSPORT).toEqual("recording");
    vi.stubEnv("ARGUS_ORDERED_TABLE_OCR","true");
    vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",dataPath);
    if(stockOcr){env.OCR_PROVIDER="auto";env.OCR_LANG_PATH=path.dirname(dataPath!);env.OCR_LANGUAGES="eng";}
    const policy=await db.sourcingPolicy.findFirst();
    if(policy)await db.sourcingPolicy.update({where:{id:policy.id},data:{commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
    else await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="660" height="220"><rect width="660" height="220" fill="#fff"/>'+
      '<g font-family="Arial" font-size="19" fill="#151515">'+
      '<text y="42"><tspan x="24">Line</tspan><tspan x="98">Description</tspan><tspan x="504">Qty</tspan><tspan x="580">Unit</tspan></text>'+
      '<text y="101"><tspan x="26">1</tspan><tspan x="98">M18 x 85 Hex Bolt DIN 933 A4-80</tspan><tspan x="505">26</tspan><tspan x="581">PCS</tspan></text>'+
      '<text y="159"><tspan x="26">2</tspan><tspan x="98">M12 Hex Nut DIN 934 A4-80</tspan><tspan x="505">60</tspan><tspan x="581">PCS</tspan></text></g></svg>';
    const png=await sharp(Buffer.from(svg)).png().toBuffer();
    const companion=await sharp({create:{width:355,height:257,channels:3,background:"#ccc"}}).png().toBuffer();
    const invalid=Buffer.concat([png,Buffer.from("UNEXPECTED TRAILING CONTENT","ascii")]);
    const run=async({buyer=true,message=body,files=[{filename:attachmentName,buffer:png}]}={})=>{
      const key=randomUUID(),from=key+"@example.invalid";
      if(buyer)await db.contact.create({data:{kind:"CUSTOMER",email:from}});
      const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,subject:"RFQ",body:message,attachments:files});
      for(const type of [JOB_TYPES.INGEST_MESSAGE,JOB_TYPES.EXTRACT_ENQUIRY]){
        expect(await runNextJob("ordered-local-worker",{organizationId:"org_mfbmt",types:[type]})).toMatchObject({outcome:"completed"});
      }
      return db.enquiry.findUniqueOrThrow({where:{id:(await db.message.findUniqueOrThrow({where:{id:msg.messageId}})).enquiryId!},
        include:{items:true,attachments:true}});
    };
    const good=await run();
    expect(good.attachments).toHaveLength(1);
    const meta=JSON.parse(good.extractedJson!);
    expect(meta.procurement.orderedRasterVerification).toMatchObject({kind:"ORIGINAL_ORDERED_SINGLE_PNG",count:2,sha256:good.attachments[0].sha256,stockReader:stockOcr?"fresh-raster-ocr":"not-used"});
    const rows=good.items.sort((a,b)=>a.lineNo-b.lineNo);
    expect(rows.map(r=>[r.description,Number(r.quantity),r.unit])).toEqual([
      ["M18 x 85 Hex Bolt DIN 933 A4-80",26,"pcs"],["M12 Hex Nut DIN 934 A4-80",60,"pcs"],
    ]);
    for(const row of rows)expect(JSON.parse(row.extractedJson!).procurementEvidence.raster.sha256).toEqual(good.attachments[0].sha256);
    expect(await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:good.id}}})).toEqual(1);
    expect(await currentOrderedPngScope(good)).toBeTruthy();
    await extractEnquiryById(good.id,{forceDocumentProcessing:true});
    expect((await db.enquiryItem.findMany({where:{enquiryId:good.id,retiredAt:null},orderBy:{lineNo:"asc"}})).map(row=>row.id)).toEqual(rows.map(row=>row.id));
    expect(await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:good.id}}})).toBe(1);

    if(stockOcr){
      expect(good.attachments[0].extractionStatus).toBe("OCR_USED");
      expect(good.attachments[0].processingStatus).toMatch(/^(?:PARTIAL|COMPLETED)$/);
      expect(good.attachments[0].textExtract?.trim().length).toBeGreaterThan(0);
      const title="Hex Bolt M8X18MM SS316 DIN 933";
      const card=await sharp(Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="#fff"/>'+
        ['Material No. MW123 Material List. '+title,'Description: '+title,'Unit: EA','End of material card.'].map((line,i)=>'<text x="25" y="'+(68+96*i)+'" fill="#000" font-family="Arial" font-size="40">'+line+'</text>').join("")+'</svg>')).png().toBuffer();
      const cardResult=await run({message:"Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\nQty: 17 Nos\nAttachment: item-card.png",files:[{filename:"item-card.png",buffer:card}]});
      expect(cardResult.attachments[0].extractionStatus).toBe("OCR_USED");
      expect(JSON.parse(cardResult.extractedJson!).procurement.cardDemandVerification).toMatchObject({filename:"item-card.png",materialNumber:"MW123"});
      expect(cardResult.items.map(row=>[row.description,Number(row.quantity),row.unit])).toEqual([[title,17,"pcs"]]);
      expect((await getOwnerWorkQueue({limit:100})).items.filter(line=>line.dealKey.includes(good.id)||line.dealKey.includes(cardResult.id))).toEqual([]);
    }

    await db.message.update({where:{enquiryId:good.id},data:{body:body.replace("2 line","3 line")}});
    expect(await currentOrderedPngScope(good)).toBeNull();
    if(stockOcr)expect((await getOwnerWorkQueue({limit:100})).items.some(line=>line.dealKey.includes(good.id))).toBe(true);
    const stale=await discoverEnquiryLines(good.id);
    expect(stale.lines).toHaveLength(2);
    expect(stale.lines.every(l=>l.action==="NONE"&&l.reason?.includes("retained original"))).toBe(true);
    for(const args of [{buyer:false},{message:body.replace("2 line","3 line")},
      {files:[{filename:attachmentName,buffer:png},{filename:"extra.png",buffer:companion}]},
      {files:[{filename:attachmentName,buffer:invalid}]}]){
      const negative=await run(args);
      expect(negative.items).toHaveLength(0);
      expect(JSON.parse(negative.extractedJson!).procurement.orderedRasterVerification).toBeNull();
      expect(await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:negative.id}}})).toEqual(0);
    }
    expect(await db.outboundMessage.count()).toEqual(0);
  }),150000);
});
