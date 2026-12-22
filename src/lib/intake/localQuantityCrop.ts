import path from "node:path";
import {procurementUnit} from "../catalog/procurementUnits";
import {stockTextDisagrees} from "../workflow/orderedPngTable";
type Box={left:number;top:number;width:number;height:number};
type Line={cells:[string,string,string,string];bounds:Box[]};
export type ResolvedImageCount={line:number;pageOcr:string;layoutQuantity:string;cropQuantity:string;cropConfidence:number;bounds:Box};

/** A full-page read that materially disagrees is never silently discarded.
 * Only a quantity may be resolved here: unchanged ordinal, product and unit;
 * both layout passes already agreed; now independently segment the original
 * cell, require the full unambiguous literal and preserve the dissenting read.
 * Never use these provisional readings for purchasing. */
export async function reconcileLocalCount(text:string,rows:Line[],original:Buffer,w:number,h:number,language:string|undefined):Promise<ResolvedImageCount[]|null>{
 if(!stockTextDisagrees(text,rows))return [];
 if(!language||!path.isAbsolute(language)||text.length>20_000)return null;
 const disputed:ResolvedImageCount[]=[];
 const repaired=text.split(/\r?\n/).map(line=>{
  const m=/^([1-9]\d?) +([^|]{5,360}) +([1-9][\d,]{0,11}) +([a-z]{1,5})$/i.exec(line.replace(/[\t \u00a0]+/g," ").trim());
  if(!m)return line;
  const r=rows[Number(m[1])-1];
  if(!r||r.cells[0]!==m[1]||r.cells[1]!==m[2]||r.cells[2]===m[3]||!procurementUnit(m[4])||procurementUnit(m[4])!==procurementUnit(r.cells[3]))return line;
  disputed.push({line:Number(m[1]),pageOcr:m[3],layoutQuantity:r.cells[2],cropQuantity:"",cropConfidence:0,bounds:r.bounds[2]});
  return [m[1],m[2],r.cells[2],m[4]].join(" ");
 }).join("\n");
 if(!disputed.length||disputed.length>3||new Set(disputed.map(r=>r.line)).size!==disputed.length||stockTextDisagrees(repaired,rows))return null;
 const sharp=(await import("sharp")).default;
 const {createWorker,PSM,OEM}=await import("tesseract.js");
 let expired=false,timer:ReturnType<typeof setTimeout>|undefined,worker:Awaited<ReturnType<typeof createWorker>>|undefined;
 try{
  const run=async()=>{
   const oriented=await sharp(original,{limitInputPixels:4_000_000,failOn:"warning"}).rotate().flatten({background:"#fff"}).png().toBuffer({resolveWithObject:true});
   if(expired||oriented.info.width!==w||oriented.info.height!==h)return null;
   const proc=await createWorker("eng",OEM.LSTM_ONLY,{langPath:path.dirname(language),gzip:false,cacheMethod:"none",errorHandler:()=>{}});
   if(expired){await proc.terminate();return null;}worker=proc;
   // Unrestricted alphabet: a printed letter or decimal cannot be coerced into digits.
   await proc.setParameters({tessedit_pageseg_mode:PSM.SINGLE_WORD});
   for(const d of disputed){
    const b=d.bounds;
    const left=Math.max(0,Math.floor(b.left*w)-2),top=Math.max(0,Math.floor(b.top*h)-2);
    const width=Math.min(w-left,Math.ceil((b.left+b.width)*w)-left+2),height=Math.min(h-top,Math.ceil((b.top+b.height)*h)-top+2);
    if(expired||width<3||height<3||width>460||height>240)return null;
    const crop=await sharp(oriented.data).extract({left,top,width,height}).resize({height:Math.min(210,Math.max(80,height*2)),kernel:"lanczos3"}).greyscale()
      .extend({top:18,bottom:18,left:18,right:18,background:"#fff"}).png().toBuffer();
    const {data}=await proc.recognize(crop);const literal=data.text.trim();
    if(literal!==d.layoutQuantity||!Number.isFinite(data.confidence)||data.confidence<88)return null;
    d.cropQuantity=literal;d.cropConfidence=data.confidence;
   }
   return disputed;
  };
  return await Promise.race([run(),new Promise<null>(resolve=>{timer=setTimeout(()=>{expired=true;resolve(null);},20_000);})]);
 }catch{return null;}finally{expired=true;if(timer)clearTimeout(timer);if(worker)await worker.terminate().catch(()=>{});}
}
