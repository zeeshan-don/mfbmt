import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { originalFrameCount } from "../src/lib/intake/sourceFrameCount";
import { visualCoverageIssue } from "../src/lib/intake/visualSourceCoverage";
import { classifyProcurementPacket } from "../src/lib/intake/procurementPacket";
import type { SourceDocument } from "../src/lib/ai/extract";

const image=(filename:string,width=500,height=250): SourceDocument=>({
  filename,kind:"image",format:"PNG",text:"",images:["pixels"],pageCount:1,metadata:{width,height,frameCount:1,inline:true}
});
describe("unattended visual source coverage",()=>{
  it("routes substantial inline and logo-named images, but can skip a proven blank single pixel",()=>{
    const a=image("RFQ.png"),b=image("signature.png"),pixel=image("pixel.png",1,1);
    const p=classifyProcurementPacket([a,b,pixel],{id:"m",subject:"RFQ",body:"Please quote attached RFQ.png and signature.png."});
    expect(p.visionReviewDocuments).toEqual([a,b]);
    expect(p.decisions.filter(x=>x.decision==="SKIP").map(x=>x.filename)).toEqual(["pixel.png"]);
  });
  it("does not use the OCR text-first path to bypass source verification",()=>{
    const doc={...image("rfq.png"),text:"RFQ request for quotation\nDescription | Qty | Units\n1 pcs hex bolt M6"};
    const p=classifyProcurementPacket([doc],{id:"m",subject:"RFQ",body:"Please quote attached."});
    expect(p.visionReviewDocuments).toContain(doc);
  });
  it("validates page coverage by physical page number, including duplicate or missing renders",()=>{
    const pdf:SourceDocument={kind:"pdf",format:"PDF",filename:"rfq.pdf",text:"",pageCount:2,images:["x","y"],imagePages:[2,1],metadata:{declaredPageCount:2,skippedPages:0}};
    expect(visualCoverageIssue(pdf)).toBeNull();
    for(const change of [{imagePages:[1,1]},{imagePages:[0,1]},{images:["x"],imagePages:[1]},
      {metadata:{declaredPageCount:3,skippedPages:1}}]) expect(visualCoverageIssue({...pdf,...change})).not.toBeNull();
  });
  it("marks an incomplete PDF as a source-specific packet issue",()=>{
    const d:SourceDocument={kind:"pdf",filename:"rfq.pdf",pageCount:2,text:"",images:["x"],imagePages:[1],metadata:{declaredPageCount:2,skippedPages:0}};
    const p=classifyProcurementPacket([d],{id:"m",subject:"RFQ",body:"Please quote the attached rfq.pdf."});
    expect(p.issues.some(x=>x.includes(d.filename)&&x.includes("original PDF page"))).toBe(true);
  });
  it("counts the original raster, not an already flattened render",async()=>{
    const make=()=>sharp({create:{width:4,height:4,channels:3,background:"#345"}});
    const png=await make().png().toBuffer(),jpeg=await make().jpeg({progressive:true}).toBuffer();
    expect(originalFrameCount(png,"PNG")).toBe(1);expect(originalFrameCount(jpeg,"JPEG")).toBe(1);
    expect(originalFrameCount(Buffer.concat([jpeg,jpeg]),"JPEG")).toBeNull();
    expect(originalFrameCount(Buffer.concat([png,Buffer.alloc(1)]),"PNG")).toBeNull();
    const at=png.indexOf("IDAT")-4,chunk=Buffer.alloc(20);
    chunk.writeUInt32BE(8);chunk.write("acTL",4);chunk.writeUInt32BE(3,8);
    expect(originalFrameCount(Buffer.concat([png.subarray(0,at),chunk,png.subarray(at)]),"PNG")).toBe(3);
    expect(visualCoverageIssue({...image("still.png"), metadata:{frameCount:3}})).not.toBeNull();
  });
});
