import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { originalFrameCount } from "../intake/sourceFrameCount";
import { evaluateUnassignedVisualTableEvidence, type VisualTableOcrPass } from "../intake/visualTableEvidence";
import type { proveAttachmentIntegrityDiagnostic } from "./attachmentIntegrityDiagnostic";

type Diagnostic = NonNullable<ReturnType<typeof proveAttachmentIntegrityDiagnostic>>;
type Stored = {id:string; messageId:string|null; sha256:string; sizeBytes:number; storagePath:string};
const MAX_PIXELS=4_000_000;
const MAX_FILE=2_000_000;
const MAX_DATA=32_000_000;

// A threshold learned from this rendition's grayscale histogram, not the
// buyer, item names, quantities, or a hand-selected case-specific threshold.
function otsuThreshold(gray:Buffer):number|null {
  if(!gray.length || gray.length>MAX_PIXELS)return null;
  const histogram=new Uint32Array(256);
  let total=0;
  for(const value of gray){histogram[value]++;total+=value;}
  let mass=0,sum=0,best=-1,cutoff:number|null=null;
  for(let i=0;i<255;i++){
    mass+=histogram[i];sum+=i*histogram[i];
    if(!mass||mass===gray.length)continue;
    const delta=sum/mass-(total-sum)/(gray.length-mass);
    const separation=mass*(gray.length-mass)*delta*delta;
    if(separation>best){best=separation;cutoff=i;}
  }
  return cutoff;
}


/** Optional CPU-only second reader. This metadata is never a procurement row,
 * product verification, sourcing approval, or assignment of the image to the RFQ.
 * Keep the original diagnostic and unresolved sibling in every outcome. */
export async function readIntactTableObservation(diagnostic:Diagnostic, attachments:readonly Stored[],
  readOriginal:(location:string)=>Promise<Buffer>) {
  if(diagnostic.files.length!==2||attachments.length!==2||new Set(diagnostic.files.map(x=>x.id)).size!==2||
    new Set(diagnostic.files.map(x=>x.sha256)).size!==2||diagnostic.files.filter(x=>x.structure==="UNVERIFIED").length!==1)return null;
  const f=diagnostic.files.find(x=>x.structure==="SINGLE_FRAME");
  const stored=f && attachments.find(x=>x.id===f.id);
  if (!f||!stored||stored.messageId!==diagnostic.messageId||stored.sha256!==f.sha256||
    stored.sizeBytes!==f.sizeBytes||f.sizeBytes<33||f.sizeBytes>MAX_FILE) return null;
  const source=await readIntactLocalPng(stored,readOriginal);
  if(!source)return null;
  const result=evaluateUnassignedVisualTableEvidence({mode:"local-ocr-rehearsal",context:"CURRENT_BUYER_REQUEST",...source});
  if(result.status!=="unassigned")return null;
  return {version:1, messageId:diagnostic.messageId,enquiryId:diagnostic.enquiryId,attachmentId:f.id,
    sourceWidth:source.receipt.width,sourceHeight:source.receipt.height,method:"TESSERACT_TWO_PREPROCESSINGS",...result};
}

/** Read from a hash-bound stored PNG, with explicit local language data only.
 * This parser cannot establish the PNG's purpose in the current email. */
export async function readIntactLocalPng(f:Stored,readOriginal:(location:string)=>Promise<Buffer>) {
  return readIntactLocalRaster(f,readOriginal,"PNG",process.env.ARGUS_LOCAL_TABLE_OCR_DATA);
}

// Native local row proving uses the packaged, pinned English trained data.
// An explicit native opt-in is independent of the generic OCR provider; an
// absent opt-in uses the packaged language only when generic OCR is enabled.
// A wrong override must fail closed, not fall through to another location or a
// remote worker language download. The decoder still verifies file and bounds.
export function nativeTableLanguagePath():string|undefined {
  const bundle=path.join(process.cwd(),"eng.traineddata");
  const local=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
  const exact=(p:string)=>path.isAbsolute(p)&&!/^[/\\]{2}/.test(p)&&path.resolve(p)===bundle;
  if(local?.trim())return exact(local)?bundle:undefined;
  if((process.env.OCR_PROVIDER??"auto").trim().toLowerCase()==="none")return undefined;
  const generic=process.env.OCR_LANG_PATH;
  if(generic?.trim()&&(!path.isAbsolute(generic)||!exact(path.join(generic,"eng.traineddata"))))return undefined;
  return bundle;
}
/** Strictly local PNG/JPEG decoder with unchanged size and dual-read limits. */
export async function readIntactLocalRaster(f:Stored,readOriginal:(location:string)=>Promise<Buffer>,format:"PNG"|"JPEG",dataPath:string|undefined,adaptive=false,closedCard=false) {
  if (!dataPath || !path.isAbsolute(dataPath) || /^[/\\]{2}/.test(dataPath) || path.basename(dataPath)!=="eng.traineddata") return null;
  if(!/^[a-f0-9]{64}$/.test(f.sha256)||!Number.isSafeInteger(f.sizeBytes)||f.sizeBytes<33||f.sizeBytes>MAX_FILE)return null;
  try {
    const dataStat=await stat(dataPath);
    if(!dataStat.isFile()||dataStat.size<1||dataStat.size>MAX_DATA)return null;
    const original=await readOriginal(f.storagePath);
    if(original.length!==f.sizeBytes||createHash("sha256").update(original).digest("hex")!==f.sha256||
      originalFrameCount(original,format)!==1) return null;
    const sharp=(await import("sharp")).default;
    const limit=adaptive?MAX_PIXELS:MAX_PIXELS/16;
    const meta=await sharp(original,{limitInputPixels:limit,failOn:"warning"}).metadata();
    const orientation=meta.orientation??1;
    if(meta.format!==format.toLowerCase()||!Number.isInteger(orientation)||orientation<1||orientation>8||(!adaptive&&orientation!==1))return null;
    const width=adaptive?(meta.autoOrient?.width??meta.width):meta.width;
    const height=adaptive?(meta.autoOrient?.height??meta.height):meta.height;
    if(!width||!height||width*height>limit)return null;
    const scale=closedCard?1:adaptive?Math.floor(4*Math.min(4,Math.sqrt(MAX_PIXELS/(width*height)),6000/width,6000/height))/4:4;
    const targetW=Math.round(width*scale),targetH=Math.round(height*scale);
    if(scale<1||targetW*targetH>MAX_PIXELS||targetW>6000||targetH>6000)return null;
    let image=sharp(original,{limitInputPixels:limit,failOn:"warning"});
    if(adaptive)image=image.rotate();
    image=image.resize(targetW,targetH,{kernel:"lanczos3"}).greyscale();
    const threshold=otsuThreshold(await image.clone().raw().toBuffer());
    if(threshold===null)return null;
    const [plain,binary]=await Promise.all([image.clone().png().toBuffer(),image.clone().threshold(threshold).png().toBuffer()]);

    const {createWorker,PSM,OEM}=await import("tesseract.js");
    // An explicit local directory selects the filesystem language loader, not a
    // network fallback. Disable both cache reads/writes and the default error logger.
    let expired=false,timer:ReturnType<typeof setTimeout>|undefined;
    let worker:Awaited<ReturnType<typeof createWorker>>|undefined;
    try {
      const run=async()=>{
        const created=await createWorker("eng",OEM.LSTM_ONLY,{langPath:path.dirname(dataPath),gzip:false,cacheMethod:"none",errorHandler:()=>{}});
        if(expired){await created.terminate();return null;}
        worker=created;
        const passes:VisualTableOcrPass[]=[];
        // Full, already labelled closed-card text needs two independent page
        // segmentations at native resolution, not sparse enlarged table cells.
        // This mode never changes the ordinary table OCR profiles or parser.
        const profiles=closedCard?[["native-card-auto",original,PSM.AUTO],["native-card-block",plain,PSM.SINGLE_BLOCK]] as const:[["sparse-lanczos",plain,PSM.SPARSE_TEXT],["sparse-lanczos-binarized",binary,PSM.SPARSE_TEXT]] as const;
        for(const [profile,buffer,psm] of profiles){
          if(expired)return null;
          await worker.setParameters({tessedit_pageseg_mode:psm});
          const {data}=await worker.recognize(buffer,{}, {text:false,tsv:true});
          if(!data.tsv)return null;
          passes.push({profile,tsv:data.tsv});
        }
        return {original,orientation,scale,receipt:{sha256:f.sha256,byteLength:f.sizeBytes,width,height,originalFrameCount:1},passes};
      };
      return await Promise.race([run(),new Promise<null>(resolve=>{timer=setTimeout(()=>{expired=true;resolve(null);},30000);})]);
    } finally {expired=true;if(timer)clearTimeout(timer);if(worker)await worker.terminate().catch(()=>{});}
  } catch {return null;}
}
