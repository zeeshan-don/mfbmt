import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { originalFrameCount } from "./sourceFrameCount";
import { quoteTableRows } from "./detachedQuoteRows";
import { env } from "../env";

/** A bounded local transcription, NOT an authenticated supplier offer.
 * First establish actual ruling and explicit column headers; no product, price,
 * default currency or field position is filled from a template. */
export async function transcribeQuoteGrid(bytes:Buffer,format:string,sourceId:string){
 if(env.OCR_PROVIDER==="none"||bytes.length>4_000_000||originalFrameCount(bytes,format)!==1)return [];
 const lang=[env.OCR_LANG_PATH,process.cwd(),path.join(process.cwd(),"ocr")].find(p=>p&&fs.existsSync(path.join(p,"eng.traineddata")));
 if(!lang)return []; // Never download a language pack while opening mail.
 const {default:sharp}=await import("sharp"); const image=sharp(bytes,{limitInputPixels:4_000_000});
 const meta=await image.metadata(); if(!meta.width||!meta.height||meta.width<240||meta.height<50||meta.width>2200||meta.height>2000||(meta.orientation??1)!==1)return [];
 const {data:d,info:{width:w,height:h}}=await image.greyscale().raw().toBuffer({resolveWithObject:true});
 const frac=(y:number,th:number)=>{let n=0;for(let x=1;x<w-1;x++)if(d[y*w+x]<th)n++;return n/(w-2)};
 let headerEnd=0;while(headerEnd<h-1&&frac(headerEnd,175)>.55)headerEnd++;
 if(headerEnd<10||headerEnd>100||headerEnd>h*.4)return [];
 const collapse=(vals:number[])=>{const out:number[]=[];let last=-10;for(const n of vals){if(n-last>2)out.push(n);last=n}return out};
 const xgrid=collapse(Array.from({length:w},(_,x)=>x).filter(x=>{let n=0;for(let y=headerEnd+2;y<h-2;y++)if(d[y*w+x]<231)n++;return n/(h-headerEnd-4)>.86}));
 const ygrid=collapse(Array.from({length:h-headerEnd-2},(_,i)=>i+headerEnd+2).filter(y=>frac(y,231)>.85));
 if(!xgrid.length||!ygrid.length)return [];
 if(xgrid[0]>3)xgrid.unshift(0); if(w-1-xgrid.at(-1)!>3)xgrid.push(w-1);
 const ys=[headerEnd-1,...ygrid];if(h-1-ys.at(-1)!>3)ys.push(h-1);
 if(xgrid.length<5||xgrid.length>9||ys.length<2||ys.length>26||xgrid.some((n,i)=>i&&n-xgrid[i-1]<18)||
  ys.some((n,i)=>i&&(n-ys[i-1]<10||n-ys[i-1]>180))||(xgrid.length-1)*(ys.length-1)>125)return [];
 const {createWorker,PSM}=await import("tesseract.js");
 const worker=await createWorker("eng",1,{langPath:lang,gzip:false,cachePath:path.join(os.tmpdir(),"mfbmt-tesseract")});
 // Guard worker-thread crashes and bound the whole document, not each cell.
 let timer:ReturnType<typeof setTimeout>|undefined;
 const stop=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("local quote OCR timed out")),45_000);timer.unref();
  const raw=worker as unknown as {worker?:{on?:(event:string,handler:(e:Error)=>void)=>void}};raw.worker?.on?.("error",reject)});
 try{return await Promise.race([stop,(async()=>{
  await worker.setParameters({tessedit_pageseg_mode:PSM.SINGLE_LINE});
  const read=async(b:Buffer)=>(await worker.recognize(b)).data.text.trim().replace(/\s+/g," ");
  const header:string[]=[];
  for(let i=0;i<xgrid.length-1;i++){
   const left=xgrid[i]+2,cw=xgrid[i+1]-left-2,ch=headerEnd-4; if(ch<4||cw<5)return [];
   const bottom=headerEnd-4;let cut=cw,run=0;
   for(let x=cw-1;x>=Math.floor(cw*.4);x--){if(d[bottom*w+left+x]>136){run++;continue}if(run>=5){cut=x+1;break}run=0}
   const rgb=Buffer.alloc(cw*ch,255);
   for(let y=0;y<ch;y++)for(let x=0;x<cut;x++)rgb[y*cw+x]=d[(y+2)*w+left+x]>134?0:255;
   const b=await sharp(rgb,{raw:{width:cw,height:ch,channels:1}}).trim({background:"#fff",threshold:20}).resize({height:70}).extend({left:24,right:24,top:24,bottom:24,background:"#fff"}).png().toBuffer();
   const norm=(s:string)=>s.replace(/^[|_\s]+|[|_\s]+$/g,"").trim();
   const known=(s:string)=>/^(?:(?:material |item |product )?description|(?:unit )?price|qty|quantity|unit|uom|unit of measure|no\.?|s(?:r|l)?\.?\s*no\.?)$/i.test(s);
   let label=norm(await read(b));
   if(!known(label)){
    // Tiny serifs and antialiasing are lost in threshold-only reads. Retry
    // the same header crop without correcting an ambiguous letter by fiat.
    const soft=Buffer.alloc(cw*ch,255);
    const bg=d[2*w+left];
    for(let y=0;y<ch;y++)for(let x=0;x<cut;x++)soft[y*cw+x]=255-Math.max(0,Math.min(255,(d[(y+2)*w+left+x]-bg)*255/Math.max(1,255-bg)));
    for(const scale of [4,6]){
     const alt=await sharp(soft,{raw:{width:cw,height:ch,channels:1}}).resize({width:cw*scale}).extend({left:18,right:18,top:18,bottom:18,background:"#fff"}).png().toBuffer();
     const candidate=norm(await read(alt));if(known(candidate)){label=candidate;break}
    }
   }
   header.push(label);
  }
  // Refuse an unlabelled/partly-read image before running expensive row OCR.
  if(!header.some(s=>/^(?:material |item |product )?description$/i.test(s))||
   !header.some(s=>/^(?:unit )?price$/i.test(s))||!header.some(s=>/^(?:qty|quantity)$/i.test(s))||!header.some(s=>/^(?:unit|uom)$/i.test(s)))return [];
  const rows:Array<{rowNumber:number;cells:string[]}>=[];
  for(let row=0;row<ys.length-1;row++){
   const cells:string[]=[];
   for(let col=0;col<xgrid.length-1;col++){
    const left=xgrid[col]+2,top=ys[row]+2,width=xgrid[col+1]-left-1,height=ys[row+1]-top-1;
    if(width<=0||height<=0||width>1800||width*height>160_000)return [];
    const b=await sharp(bytes,{limitInputPixels:4_000_000}).extract({left,top,width,height}).greyscale().resize({width:Math.min(width*4,4000)}).linear(1.4,-50).extend({top:10,bottom:10,left:10,right:10,background:"#fff"}).png().toBuffer();cells.push(await read(b));
   }
   rows.push({rowNumber:row+1,cells});
  }
  return quoteTableRows({id:"grid:1",source:sourceId,page:1,sheet:null,slide:null,header,rows,units:[],confidence:"MEDIUM"},sourceId,true)
    .map((r,i)=>({...r,bounds:[xgrid[0],ys[i],xgrid.at(-1)!,ys[i+1]]}));
 })()])}finally{if(timer)clearTimeout(timer);await worker.terminate().catch(()=>{})}
}