import {createHash} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it} from "vitest";
import {bindCaseRasterRows} from "../src/lib/procurement/caseRasterRows";
import {readIntactLocalRaster} from "../src/lib/workflow/retainedTableObservation";
import type {VisualTableOcrPass} from "../src/lib/intake/visualTableEvidence";

const sha=(b:string|Buffer)=>createHash("sha256").update(b).digest("hex");
const description="M12 x 50 Hex Bolt DIN 933 A2-70",v=sha("version"),id="printed-image";
const proposal={sourceId:id,sourceVersion:v,rows:[{sourceLine:1,description,quantityText:"46",unitText:"PCS"}]};
const layouts=["1 | "+description+" | 46 PCS","1 | 46 | PCS | "+description];
const syntheticTsv=(line:string,offset=0,confidence=96)=>{
 let x=26+offset;const tokens=line.split(" ");
 const parts=["1\t1\t0\t0\t0\t0\t0\t0\t1400\t240\t-1\t"];
 for(const [i,t] of tokens.entries()){const w=t.length*12;parts.push([5,1,1,1,1,i+1,x,40,w,22,confidence,t].join("\t"));x+=w+14;}
 return parts.join("\n");
};
const bind=(a:string,b=a,confidence=96,claim=proposal)=>{
 const passes:VisualTableOcrPass[]=[{profile:"sparse-lanczos",tsv:syntheticTsv(a,0,confidence)},{profile:"sparse-lanczos-binarized",tsv:syntheticTsv(b,1,confidence)}];
 return bindCaseRasterRows(passes,{width:1400,height:240,scale:1},id,v,claim);
};
it.each(layouts)("binds explicit printed separators as exact physical cells: %s",layout=>{
 expect(bind(layout)?.map(r=>r.cells)).toEqual([["1",description,"46","PCS"]]);
});
it.each([
 ["1 | "+description+" | 46","missing unit"],
 ["1 | 46 | "+description,"lost unit column"],
 ["1 | 46 | PCS | "+description+" | 5 PCS","ambiguous extra field"],
 ["1 | "+description+" | 46 PCS |","empty extra cell"],
 ["1 | "+description+" | 46 or 30 PCS","ambiguous quantity"],
 ["1 | "+description+" 5 PCS | 46 PCS","second written count"],
 ["1| "+description+" | 46 PCS","merged or uncertain field separator"],
 ["1 | "+description+" | 46 PAC","unsupported packaging code"],
] as const)("fails closed on uncertain printed layout: %s (%s)",(layout,reason)=>{
 expect(bind(layout),reason).toBeNull();
});
it("rejects OCR pass disagreement, low confidence and false model quantity even if delimiters appear valid",()=>{
 expect(bind(layouts[0],layouts[0].replace("46 PCS","48 PCS"))).toBeNull();
 expect(bind(layouts[1],layouts[1],84)).toBeNull();
 expect(bind(layouts[1],layouts[1],96,{...proposal,rows:[{...proposal.rows[0],quantityText:"48"}]})).toBeNull();
});
it.each(layouts)("reads both explicitly separated layouts from actual original raster bytes with independent local OCR: %s",async text=>{
 const fields=text.split(" | "),cells=fields.length===3?[{x:40,text:fields[0]},{x:120,text:"|"},{x:178,text:fields[1]},{x:830,text:"|"},{x:890,text:fields[2]}]:[{x:40,text:fields[0]},{x:120,text:"|"},{x:178,text:fields[1]},{x:250,text:"|"},{x:315,text:fields[2]},{x:450,text:"|"},{x:540,text:fields[3]}];
 const words=cells.map(c=>'<text x="'+c.x+'" y="125">'+c.text+'</text>').join("");
 const raw=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1300" height="240"><rect width="1300" height="240" fill="white"/><g font-family="Arial" font-size="34" fill="black">'+words+'</g></svg>')).png().toBuffer();
 const data=await readIntactLocalRaster({id,messageId:"m",sha256:sha(raw),sizeBytes:raw.length,storagePath:"sole-local-test"},async()=>raw,"PNG",resolve("eng.traineddata"),true);
 expect(data).toBeTruthy();const r=bindCaseRasterRows(data!.passes,{width:data!.receipt.width,height:data!.receipt.height,scale:data!.scale},id,v,proposal);
 expect(r,data!.passes.map(p=>p.tsv.split("\n").filter(l=>l.startsWith("5\t")).map(l=>l.split("\t").slice(-2).join(":")).join(" ")).join(" / ")).toHaveLength(1);
 expect(r?.[0].cells).toEqual(["1",description,"46","PCS"]);
},85000);
it("keeps a cramped original whose separator merges into other glyphs safely held",async()=>{
 const text=layouts[1];
 const raw=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1300" height="240"><rect width="1300" height="240" fill="white"/><text x="40" y="125" font-family="Arial" font-size="32" fill="black">'+text+'</text></svg>')).png().toBuffer();
 const data=await readIntactLocalRaster({id,messageId:"m",sha256:sha(raw),sizeBytes:raw.length,storagePath:"sole-local-test"},async()=>raw,"PNG",resolve("eng.traineddata"),true);
 expect(data).toBeTruthy();
 expect(bindCaseRasterRows(data!.passes,{width:data!.receipt.width,height:data!.receipt.height,scale:data!.scale},id,v,proposal)).toBeNull();
},85000);
it.each(layouts)("records the original cramped 850x500 fixture without inventing separators: %s",async text=>{
 const raw=await sharp(Buffer.from(`<svg width="850" height="500"><rect width="850" height="500" fill="white"/><text x="25" y="100" font-size="20">${text}</text></svg>`)).png().toBuffer();
 const data=await readIntactLocalRaster({id,messageId:"m",sha256:sha(raw),sizeBytes:raw.length,storagePath:"sole-local-test"},async()=>raw,"PNG",resolve("eng.traineddata"),true);
 expect(data).toBeTruthy();
 const tokens=data!.passes.map(p=>p.tsv.split("\n").filter(l=>l.startsWith("5\t")).map(l=>l.split("\t").slice(-2).join(":")).join(" "));
 const bound=bindCaseRasterRows(data!.passes,{width:data!.receipt.width,height:data!.receipt.height,scale:data!.scale},id,v,proposal);
 console.log("CRAMPED_PRINTED_RECEIPT "+JSON.stringify({layout:text,tokens,bound:bound?.map(r=>r.cells)??null}));
 expect(bound).toBeNull();
},85000);
