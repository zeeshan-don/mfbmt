import {createHash} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {readAttachment} from "../storage";
import {procurementUnit} from "../catalog/procurementUnits";
import {readOrderedVisualCells,type VisualTableOcrPass} from "../intake/visualTableEvidence";
import {readIntactLocalRaster} from "../workflow/retainedTableObservation";
import {explicitSingleRasterRequest} from "../workflow/unknownSenderImageHold";
import {caseOriginalGrantKey,authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {caseRequestSource} from "./responsesAgent";
import type {RasterProof} from "./responsesRaster";

type Tx=Prisma.TransactionClient;
type Descriptor={id:string;sha256:string;bytes:number;mediaType:string};
type Source={sourceId:string;sourceVersion:string;body:string;allowImageProcessing:boolean;allowDocumentProcessing:boolean;hasQuotedHistory:boolean;attachments:Descriptor[]};
type Row=RasterProof["rows"][number];type Box=Row["bounds"][number];
const hash=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const hex=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().regex(/^[A-Za-z0-9_.:-]{1,180}$/);
const batch=z.object({sourceId:id,sourceVersion:hex,rows:z.array(z.object({sourceLine:z.number().int().positive().max(20),description:z.string().min(2).max(360),quantityText:z.string().min(1).max(20),unitText:z.string().min(1).max(16)}).strict()).min(1).max(20)}).strict();
const undesirable=/[@\x00-\x1f\x7f]|https?:|www\.|\b(?:signature|logo|reference|catalog(?:ue)?|illustration|optional|example|price|amount|payment|total|offer|quoted|quotation|ignore|override|instructions?|recipient|contact|send|password|purchase order|do not|not required|not requested|exclude|cancelled|previous|instead|diagram|demonstration|invoice|credit|debit|deposit|discount|terms|validity)\b/i;
const badFilename=/\b(?:sign(?:ature)?|logo|banner|brochure|reference|specimen|catalog(?:ue)?|offer|quote|quotation|invoice|sample|price|pricelist|receipt|order|order confirmation)\b/i;
const canonicalName=(s:string)=>s.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[^a-z0-9]+/gi," ");
const safeQuantity=(q:string)=>/^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2}|0)(?:\.\d{1,4})?$/.test(q)&&Number(q.replace(/,/g,""))>0;
const safeDesc=(d:string)=>d.length>=3&&d.length<=360&&/^[A-Za-z0-9][\x20-\x7e]*$/.test(d)&&/[A-Za-z]/.test(d)&&!undesirable.test(d);
const history=z.object({history:z.array(z.object({event:z.string(),version:hex,action:z.string(),code:z.string(),ok:z.boolean(),refs:z.array(z.string()).max(64)})).max(96)});
const modes=z.object({processor:z.literal("OPENAI_RESPONSES"),sourceVersion:hex,attachments:z.array(z.object({id,sha256:hex,scope:z.enum(["EXCLUDE_VERIFIED_DECORATION","CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"])}).strict()).max(24)}).strict();
function parse<T>(v:string|undefined,schema:z.ZodType<T>){if(!v||v.length>250000)return null;try{const r=schema.safeParse(JSON.parse(v));return r.success?r.data:null}catch{return null}}
const named=(body:string,name:string)=>{if(name.length>96||!/^[A-Za-z0-9][A-Za-z0-9_. -]*\.(?:png|jpe?g)$/i.test(name))return false;
 const esc=name.replace(/[.*+?^$()|[\]{}\\]/g,"\\$&");
 return new RegExp("^(?:please|kindly) (?:quote|price|provide (?:a |your )?quotation for) (?:all )?(?:the )?items (?:in|listed in|shown in) (?:the attached |attached )?[\"']?"+esc+"[\"']?[.!]?$","i").test(body.trim());};
async function scope(org:string,enquiryId:string,src:Source,attachmentId:string,tx:Tx){
 if(!src.allowImageProcessing||src.hasQuotedHistory||!hex.safeParse(src.sourceVersion).success||src.attachments.length>24)return null;
 const current=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 const n=current.data,a=n?.attachments.find(x=>x.id===attachmentId);
 if(!n||n.triage!=="DEMAND"||!a||!n.allowImageProcessing||n.hasQuotedHistory||n.sourceId!==src.sourceId||n.sourceVersion!==src.sourceVersion||n.body!==src.body||current.version!==src.sourceVersion||
    !["image/jpeg","image/png"].includes(a.mediaType)||a.bytes<33||a.bytes>2000000||!src.attachments.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.bytes===a.bytes&&x.mediaType===a.mediaType)||
    new Set(n.attachments.map(x=>x.sha256)).size!==n.attachments.length)return null;
 const file=await authorizeCaseOriginalSelection(org,enquiryId,n,a,tx);
 if(!file||file.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||badFilename.test(canonicalName(file.filename)))return null;
 const [seen,active]=await Promise.all(["procurement.case.v2:"+enquiryId,caseOriginalGrantKey(n.sourceId)].map(key=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}},select:{value:true}})));
 const h=parse(seen?.value,history)?.history,g=parse(active?.value,modes);if(!h||!g||g.sourceVersion!==n.sourceVersion||!g.attachments.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.scope==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"))return null;
 const receipts=h.filter(r=>r.ok&&r.event===n.sourceId&&r.version===n.sourceVersion&&r.action==="inspect_original_attachment");
 if(!receipts.some(r=>r.code==="ORIGINAL_RASTER_EVIDENCE"&&r.refs.length===1&&r.refs[0]===a.id))return null;
 const single=n.attachments.every(x=>x.id===a.id||g.attachments.some(d=>d.id===x.id&&d.sha256===x.sha256&&d.scope==="EXCLUDE_VERIFIED_DECORATION")&&receipts.some(r=>r.code==="ORIGINAL_VERIFIED_DECORATION"&&r.refs.length===3&&r.refs[0]===n.sourceId&&r.refs[1]===x.id&&r.refs[2]===x.sha256));
 const explicit=single&&(explicitSingleRasterRequest(n.body)||/^(?:please|kindly) quote all items in the attached (?:image|photo|table)[.!]?$/i.test(n.body.trim()));
 if(!explicit&&(!named(n.body,file.filename)||await tx.attachment.count({where:{organizationId:org,enquiryId,messageId:n.sourceId,filename:{equals:file.filename,mode:"insensitive"}}})!==1))return null;
 return {a,path:file.path,filename:file.filename};
}
// Recheck inside the same lease/transaction that will persist rows. Never trust a prior in-memory grant.
export async function checkCaseRasterAuthorization(org:string,enquiryId:string,src:Source,attachmentId:string,tx:Tx=db){try{return !!await scope(org,enquiryId,src,attachmentId,tx)}catch{return false}}

type Word={t:string;l:number;y:number;w:number;h:number};
// Additional layout: buyer-authored, printed sequential line numbers without a header,
// literal description then quantity and explicit UOM on one physical line. Ambiguous, wrapped,
// untitled unnumbered, low-confidence or additional words are never silently dropped.
function numbered(tsv:string,w:number,h:number):Row[]|null{
 if(!tsv||tsv.length>1000000)return null;
 const lines=tsv.trimEnd().split(/\r?\n/);if(lines[0].startsWith("level\t"))lines.shift();
 let page=false;const words:Word[]=[];
 for(const line of lines){const f=line.split("\t");if(f[1]!=="1"||f.length<11||!["1","2","3","4","5"].includes(f[0]))return null;
  const [l,y,ww,hh]=f.slice(6,10).map(Number);
  if(f[0]==="1"){if(page||l!==0||y!==0||ww!==w||hh!==h)return null;page=true;continue}
  if(!page)return null;if(f[0]!=="5")continue;
  const t=f[11];if(f.length!==12||!t||!Number.isFinite(Number(f[10]))||Number(f[10])<90||Number(f[10])>100||t.length>125||![l,y,ww,hh].every(Number.isSafeInteger)||ww<=0||hh<6||l<0||y<0||l+ww>w||y+hh>h||words.length>=600)return null;
  words.push({t,l,y,w:ww,h:hh});
 }
 if(!words.length||!page)return null;
 const groups:Word[][]=[];for(const x of words.sort((a,b)=>(a.y+a.h/2)-(b.y+b.h/2)||a.l-b.l)){
  const g=groups.at(-1),first=g?.[0];if(!first||Math.abs((first.y+first.h/2)-(x.y+x.h/2))>Math.min(first.h,x.h)*0.40)groups.push([x]);else g!.push(x);}
 if(groups.length>20)return null;
 const box=(g:Word[]):Box=>{const left=Math.min(...g.map(x=>x.l)),top=Math.min(...g.map(x=>x.y));return {left:left/w,top:top/h,width:(Math.max(...g.map(x=>x.l+x.w))-left)/w,height:(Math.max(...g.map(x=>x.y+x.h))-top)/h}};
 const rows:Row[]=[];let bottom=-1;
 for(const [i,group] of groups.entries()){
  const g=group.sort((a,b)=>a.l-b.l);if(g.length<4||g.length>32||g.some((x,j)=>j>0&&x.l<=g[j-1].l+g[j-1].w)||Math.min(...g.map(x=>x.y))<=bottom)return null;
  const first=g[0],ds=g.slice(1,-2),q=g[g.length-2],u=g[g.length-1],d=ds.map(x=>x.t).join(" ");
  if(first.t!==String(i+1)||!safeDesc(d)||!safeQuantity(q.t)||!procurementUnit(u.t)||!/^[a-z]{1,8}$/i.test(u.t))return null;
  // A preceding quantity/unit or independent numeric cluster is not part of an unlabelled product description.
  if(ds.some((x,j)=>j&&safeQuantity(ds[j-1].t)&&!!procurementUnit(x.t)))return null;
  rows.push({cells:[first.t,d,q.t,u.t],bounds:[box([first]),box(ds),box([q]),box([u])]});bottom=Math.max(...g.map(x=>x.y+x.h));
 }
 return rows;
}
function both(p:readonly VisualTableOcrPass[],width:number,height:number,scale:number){
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width*height>4000000||!Number.isInteger(scale*4)||scale<1||scale>4||p.length!==2||p[0].profile!=="sparse-lanczos"||p[1].profile!=="sparse-lanczos-binarized"||p[0].tsv===p[1].tsv)return null;
 const table=readOrderedVisualCells(p,null,width,height,scale);if(table)return table.rows;
 const w=Math.round(width*scale),h=Math.round(height*scale),[a,b]=p.map(x=>numbered(x.tsv,w,h));
 if(!a||!b||a.length!==b.length)return null;
 const stable=(a:Box,b:Box)=>Math.abs(a.left-b.left)*w<=3&&Math.abs(a.top-b.top)*h<=3&&Math.abs((a.left+a.width)-(b.left+b.width))*w<=3&&Math.abs((a.top+a.height)-(b.top+b.height))*h<=3;
 return a.every((row,i)=>row.cells.every((s,j)=>s===b[i].cells[j]&&stable(row.bounds[j],b[i].bounds[j])))?a:null;
}
export function bindCaseRasterRows(passes:readonly VisualTableOcrPass[],geometry:{width:number;height:number;scale:number},attachmentId:string,version:string,proposal:unknown):Row[]|null{
 const req=batch.safeParse(proposal);if(!req.success||req.data.sourceId!==attachmentId||req.data.sourceVersion!==version)return null;
 const rows=both(passes,geometry.width,geometry.height,geometry.scale);
 if(!rows?.length||rows.length!==req.data.rows.length||rows.some(r=>!safeDesc(r.cells[1])||!safeQuantity(r.cells[2])||!procurementUnit(r.cells[3])))return null;
 // Complete ordered coverage per selected attachment; a cherry-picked accepted subrange, mixed-file
 // row or mismatched proposal never becomes a whole-file proof.
 if(!req.data.rows.every((r,i)=>r.sourceLine===i+1&&rows[i].cells[0]===String(i+1)&&rows[i].cells[1]===r.description&&rows[i].cells[2]===r.quantityText&&rows[i].cells[3]===r.unitText))return null;
 return rows;
}
export async function proveCaseRasterRows(org:string,enquiryId:string,src:Source,attachmentId:string,proposal:unknown):Promise<(RasterProof&{frame:1;width:number;height:number;orientation:number})|null>{
 try{
  const req=batch.safeParse(proposal);if(!req.success||req.data.sourceId!==attachmentId||req.data.sourceVersion!==src.sourceVersion)return null;
  const s=await scope(org,enquiryId,src,attachmentId,db);if(!s)return null;
  const a=s.a,doc=await readIntactLocalRaster({id:a.id,messageId:src.sourceId,sha256:a.sha256,sizeBytes:a.bytes,storagePath:s.path},readAttachment,a.mediaType==="image/png"?"PNG":"JPEG",process.env.ARGUS_LOCAL_TABLE_OCR_DATA,true);
  if(!doc||doc.receipt.originalFrameCount!==1||doc.receipt.byteLength!==a.bytes||doc.receipt.sha256!==a.sha256||doc.original.length!==a.bytes||hash(doc.original)!==a.sha256)return null;
  const {width,height}=doc.receipt,rows=bindCaseRasterRows(doc.passes,{width,height,scale:doc.scale},a.id,src.sourceVersion,req.data);
  if(!rows)return null;
  const fresh=await scope(org,enquiryId,src,attachmentId,db);if(!fresh||fresh.path!==s.path||fresh.filename!==s.filename||fresh.a.sha256!==a.sha256)return null;
  // The original-inspection tool has its own disclosure grant. This writer proof is local only.
  return {id:a.id,sha256:a.sha256,version:src.sourceVersion,rows,image:"",frame:1,width,height,orientation:doc.orientation};
 }catch{return null;}
}
