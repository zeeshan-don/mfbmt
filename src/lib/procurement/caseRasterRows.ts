import {createHash} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import {parseJson} from "../json";
import {orderedTableDeclaration,explicitTechnicalAlternatives} from "../workflow/orderedPngTable";
import {procurementUnit} from "../catalog/procurementUnits";
import {readOrderedVisualCells,type VisualTableOcrPass} from "../intake/visualTableEvidence";
import {readIntactLocalRaster,nativeTableLanguagePath} from "../workflow/retainedTableObservation";
import {explicitSingleRasterRequest} from "../workflow/unknownSenderImageHold";
import {caseOriginalGrantKey,authorizeCaseOriginalSelection,emptyTransparentPixel} from "./caseOriginalEvidence";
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
// Narrowly scoped multi-original request: all products in both attached image
// tables, or the exact two filenames. Never infer a second product from a
// reference image, quoted history, appendix or an arbitrary attachment list.
export function explicitTwoImageRequest(body:string,names?:readonly string[]){
 const text=body.trim();
 if(/^(?:please|kindly) (?:quote|price|provide (?:a |your )?quotation for) (?:all )?(?:the )?items (?:in|listed in|shown in) both (?:the )?attached (?:images|photos|image tables|photo tables)[.!]?$/i.test(text))return true;
 if(!names||names.length!==2||names.some(n=>n.length>96||!/^[A-Za-z0-9][A-Za-z0-9_. -]*\.(?:png|jpe?g)$/i.test(n)))return false;
 const esc=(n:string)=>n.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 return [names,[names[1],names[0]]].some(ns=>new RegExp("^(?:please|kindly) (?:quote|price|provide (?:a |your )?quotation for) (?:all )?(?:the )?items (?:in|listed in|shown in) (?:the attached |attached )?[\"']?"+esc(ns[0])+"[\"']? and [\"']?"+esc(ns[1])+"[\"']?[.!]?$","i").test(text));
}
type ScopedFile={a:Descriptor;path:string;filename:string};
async function scope(org:string,enquiryId:string,src:Source,attachmentId:string,tx:Tx):Promise<(ScopedFile&{pair?:ScopedFile[];declared?:RasterProof["declared"]})|null>{
 if(!src.allowImageProcessing||src.hasQuotedHistory||!hex.safeParse(src.sourceVersion).success||src.attachments.length>24)return null;
 const current=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 const n=current.data,a=n?.attachments.find(x=>x.id===attachmentId);
 if(!n||n.triage!=="DEMAND"||!a||!n.allowImageProcessing||n.hasQuotedHistory||n.sourceId!==src.sourceId||n.sourceVersion!==src.sourceVersion||n.body!==src.body||current.version!==src.sourceVersion||
    !["image/jpeg","image/png"].includes(a.mediaType)||a.bytes<33||a.bytes>2000000||!src.attachments.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.bytes===a.bytes&&x.mediaType===a.mediaType)||
    new Set(n.attachments.map(x=>x.sha256)).size!==n.attachments.length)return null;
 const file=await authorizeCaseOriginalSelection(org,enquiryId,n,a,tx);
 if(!file||file.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return null;
 // "Order sheet/list/schedule" is not itself a purchase order. Permit this
 // generic filename only for the sole current original explicitly requested
 // for quotation. Actual purchase orders, offers, confirmations, multi-file
 // ambiguity and historical sources retain the denial; local row proof is
 // still required and creates no commercial or transmission authority.
 const genericRequestSheet=n.attachments.length===1&&/^order[ ._-]+(?:sheet|list|schedule)\.(?:png|jpe?g)$/i.test(file.filename)&&explicitSingleRasterRequest(n.body)&&/\battached (?:table|list|photo|image|items)\b/i.test(n.body);
 if(badFilename.test(canonicalName(file.filename))&&!genericRequestSheet)return null;
 const [seen,active]=await Promise.all(["procurement.case.v2:"+enquiryId,caseOriginalGrantKey(n.sourceId)].map(key=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}},select:{value:true}})));
 const h=parse(seen?.value,history)?.history,g=parse(active?.value,modes);if(!h||!g||g.sourceVersion!==n.sourceVersion||!g.attachments.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.scope==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"))return null;
 const receipts=h.filter(r=>r.ok&&r.event===n.sourceId&&r.version===n.sourceVersion&&r.action==="inspect_original_attachment");
 if(!receipts.some(r=>r.code==="ORIGINAL_RASTER_EVIDENCE"&&r.refs.length===1&&r.refs[0]===a.id))return null;
 // Reuse the vetted exact buyer declaration. A stated count and named sole PNG
 // must match this original completely; never reinterpret it as generic imagery.
 const declared=orderedTableDeclaration(n.body);
 if(declared){
  if(declared.count>20||n.attachments.length!==1||a.mediaType!=="image/png"||file.filename.toLowerCase()!==declared.filename.toLowerCase())return null;
  return {a,path:file.path,filename:file.filename,declared:{...declared,bodySha256:hash(n.body)}};
 }

 // Pair mode is all-or-nothing and needs two distinct current substantive
 // images, exact own grants, recorded inspections and explicit buyer scope.
 if(n.attachments.length===2&&n.attachments.every(x=>["image/png","image/jpeg"].includes(x.mediaType)&&x.bytes>=33&&x.bytes<=2000000)){
  const pair:ScopedFile[]=[];
  for(const x of n.attachments){
   if(!receipts.some(r=>r.code==="ORIGINAL_RASTER_EVIDENCE"&&r.refs.length===1&&r.refs[0]===x.id)||!g.attachments.some(k=>k.id===x.id&&k.sha256===x.sha256&&k.scope==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"))continue;
   const f=x.id===a.id?file:await authorizeCaseOriginalSelection(org,enquiryId,n,x,tx);
   if(!f||f.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||badFilename.test(canonicalName(f.filename)))continue;
   pair.push({a:x,path:f.path,filename:f.filename});
  }
  if(pair.length===2&&new Set(pair.map(x=>x.filename.toLowerCase())).size===2&&explicitTwoImageRequest(n.body,pair.map(x=>x.filename))){
   // The selected attachment and its sibling are both current content, not
   // merely equal metadata. The writer's recheck repeats these digests.
   for(const x of pair){try{const bytes=await readAttachment(x.path);if(bytes.length!==x.a.bytes||hash(bytes)!==x.a.sha256)return null}catch{return null}}
   return {a,path:file.path,filename:file.filename,pair};
  }
  if(explicitTwoImageRequest(n.body))return null; // not a named-file fallback
 }
 // A locally proven empty transparent pixel is an exclusion receipt even when ordinary
 // source consent originally admitted the file for inspection. Recheck the exact sibling
 // bytes and structural proof; a small opaque swatch, changed file, or ambiguous receipt
 // is never a decoration simply because of its dimensions or name.
 const single=(await Promise.all(n.attachments.map(async x=>{
  if(x.id===a.id)return true;
  if(!receipts.some(r=>r.code==="ORIGINAL_VERIFIED_DECORATION"&&r.refs.length===3&&r.refs[0]===n.sourceId&&r.refs[1]===x.id&&r.refs[2]===x.sha256))return false;
  const grant=g.attachments.find(d=>d.id===x.id&&d.sha256===x.sha256);
  if(grant?.scope==="EXCLUDE_VERIFIED_DECORATION")return true;
  if(grant?.scope!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||x.mediaType!=="image/png"||x.bytes>256)return false;
  try{
   const sibling=await authorizeCaseOriginalSelection(org,enquiryId,n,x,tx);
   if(!sibling||sibling.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return false;
   const raw=await readAttachment(sibling.path);
   return raw.length===x.bytes&&hash(raw)===x.sha256&&await emptyTransparentPixel(raw);
  }catch{return false;}
 }))).every(Boolean);
 const explicit=single&&(explicitSingleRasterRequest(n.body)||/^(?:please|kindly) quote all items in the attached (?:image|photo|table)[.!]?$/i.test(n.body.trim()));
 if(!explicit&&(!named(n.body,file.filename)||await tx.attachment.count({where:{organizationId:org,enquiryId,messageId:n.sourceId,filename:{equals:file.filename,mode:"insensitive"}}})!==1))return null;
 return {a,path:file.path,filename:file.filename};
}
// Recheck inside the same lease/transaction that will persist rows. Never trust a prior in-memory grant.
export async function checkCaseRasterAuthorization(org:string,enquiryId:string,src:Source,attachmentId:string,tx:Tx=db){try{const s=await scope(org,enquiryId,src,attachmentId,tx);if(!s)return false;if(s.declared){const raw=await readAttachment(s.path);return raw.length===s.a.bytes&&hash(raw)===s.a.sha256;}return true;}catch{return false}}
// Revalidate a previously bound declared table before source-dependent tools.
// Do not call caseRequestSource from here (the caller has already checked it).
export async function currentDeclaredRasterSource(tx:Tx,org:string,enquiryId:string,src:Source){
 const declared=orderedTableDeclaration(src.body);
 const count=await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,extractedJson:{contains:'"declared":{'}}});
 if(!declared&&!count)return true;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:{lineNo:"asc"},take:21});if(!rows.length)return true;
 const a=src.attachments[0];if(!declared||!a||!src.allowImageProcessing||src.hasQuotedHistory||src.attachments.length!==1||a.mediaType!=="image/png"||declared.count!==rows.length||declared.count>20||count!==rows.length)return false;
 const grant=await tx.appSetting.findFirst({where:{organizationId:org,key:caseOriginalGrantKey(src.sourceId)}}),g=parse(grant?.value,modes);
 if(!g||g.sourceVersion!==src.sourceVersion||g.attachments.length!==1||g.attachments[0].id!==a.id||g.attachments[0].sha256!==a.sha256||g.attachments[0].scope!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return false;
 if(rows.some((r,i)=>{const ex=parseJson<{sourceVersion?:string;sourceId?:string;sourceLine?:number;descriptionEvidence?:string;quantityText?:string;unitText?:string;raster?:{attachmentId:string;sha256:string;declared?:RasterProof["declared"]}}>(r.extractedJson,{}),p=ex.raster?.declared;return !p||p.count!==declared.count||p.filename!==declared.filename||p.bodySha256!==hash(src.body)||ex.sourceId!==src.sourceId||ex.sourceVersion!==src.sourceVersion||ex.sourceLine!==i+1||ex.raster?.attachmentId!==a.id||ex.raster?.sha256!==a.sha256||r.lineNo!==i+1||r.sourceKey!==`responses:${src.sourceId}:a:${a.id}:${i+1}`||r.sourceRef!==`attachment:${a.id}#row=${i+1}`||r.description!==ex.descriptionEvidence||explicitTechnicalAlternatives.test(r.description)||r.quantity!==Number(ex.quantityText?.replace(/,/g,""))||r.unit!==procurementUnit(ex.unitText??"");}))return false;
 const f=await tx.attachment.findFirst({where:{organizationId:org,enquiryId,messageId:src.sourceId,id:a.id,sha256:a.sha256,sizeBytes:a.bytes,mimeType:a.mediaType,supplierReplyId:null,acceptanceReviewId:null},select:{filename:true,storagePath:true,failureCode:true,detectedMime:true}});
 if(!f||f.failureCode||f.detectedMime&&f.detectedMime!==a.mediaType||f.filename.toLowerCase()!==declared.filename.toLowerCase()||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned")return false;
 try{const b=await readAttachment(f.storagePath);return b.length===a.bytes&&hash(b)===a.sha256;}catch{return false;}
}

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
  const first=g[0];
  let ds=g.slice(1,-2),q=g[g.length-2],u=g[g.length-1];
  if(g.some(x=>x.t.includes("|"))){
   // Only literal separately recognized bars can certify the printed field layout.
   // Support two explicit formats: # | description | count UOM, and
   // # | count | UOM | description. Never guess a column for an uncertain bar,
   // combine wrapped fields, or use row position when the delimiter is missing.
   const fields:Word[][]=[[]];
   for(const x of g){if(x.t==="|")fields.push([]);else if(x.t.includes("|"))return null;else fields.at(-1)!.push(x);}
   if(fields.some(x=>!x.length)||fields[0].length!==1||fields[0][0]!==first)return null;
   if(fields.length===3&&fields[2].length===2){ds=fields[1];[q,u]=fields[2];}
   else if(fields.length===4&&fields[1].length===1&&fields[2].length===1){q=fields[1][0];u=fields[2][0];ds=fields[3];}
   else return null;
  }
  const d=ds.map(x=>x.t).join(" ");
  if(first.t!==String(i+1)||!safeDesc(d)||!safeQuantity(q.t)||!procurementUnit(u.t)||!/^[a-z]{1,8}$/i.test(u.t))return null;
  // An additional requested count in the physical description is ambiguous.
  // Explicit dimension units are not a separate order quantity in a delimited cell.
  const countUnit=(x:string)=>["pcs","set","box","pack","kit","roll","pair","bundle","bag","lot","dozen"].includes(procurementUnit(x)??"");
  if(ds.some((x,j)=>j&&safeQuantity(ds[j-1].t)&&(g.some(w=>w.t==="|")?countUnit(x.t):!!procurementUnit(x.t))))return null;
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
/** A two-source grouping must be conservative about duplicate and conflicting
 * demands. Do not synthesize a merged product identity from overlapping OCR
 * tokens. Same full literal, token multiset, contained description or substantial
 * shared identifier/high token overlap across originals is an unresolved pair. */
function possiblySame(a:string,b:string){
 const norm=(v:string)=>v.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g," ").trim(),l=norm(a),r=norm(b);
 if(!l||!r||l===r||(" "+l+" ").includes(" "+r+" ")||(" "+r+" ").includes(" "+l+" "))return true;
 const at=[...new Set(l.split(" "))],bt=[...new Set(r.split(" "))],common=at.filter(x=>bt.includes(x));
 if(common.some(x=>x.length>=4&&/[a-z]/.test(x)&&/[0-9]/.test(x)))return true;
 return common.length>=2&&common.length/Math.min(at.length,bt.length)>=0.7;
}
async function readPairMember(s:ScopedFile,src:Source){
 const a=s.a,doc=await readIntactLocalRaster({id:a.id,messageId:src.sourceId,sha256:a.sha256,sizeBytes:a.bytes,storagePath:s.path},readAttachment,a.mediaType==="image/png"?"PNG":"JPEG",nativeTableLanguagePath(),true);
 if(!doc||doc.receipt.originalFrameCount!==1||doc.receipt.byteLength!==a.bytes||doc.receipt.sha256!==a.sha256||doc.original.length!==a.bytes||hash(doc.original)!==a.sha256)return null;
 return doc;
}
export async function proveCaseRasterRows(org:string,enquiryId:string,src:Source,attachmentId:string,proposal:unknown):Promise<(RasterProof&{frame:1;width:number;height:number;orientation:number})|null>{
 try{
  const req=batch.safeParse(proposal);if(!req.success||req.data.sourceId!==attachmentId||req.data.sourceVersion!==src.sourceVersion)return null;
  const s=await scope(org,enquiryId,src,attachmentId,db);if(!s)return null;
  const a=s.a,doc=await readIntactLocalRaster({id:a.id,messageId:src.sourceId,sha256:a.sha256,sizeBytes:a.bytes,storagePath:s.path},readAttachment,a.mediaType==="image/png"?"PNG":"JPEG",nativeTableLanguagePath(),true);
  if(!doc||doc.receipt.originalFrameCount!==1||doc.receipt.byteLength!==a.bytes||doc.receipt.sha256!==a.sha256||doc.original.length!==a.bytes||hash(doc.original)!==a.sha256)return null;
  const {width,height}=doc.receipt,rows=bindCaseRasterRows(doc.passes,{width,height,scale:doc.scale},a.id,src.sourceVersion,req.data);
  if(!rows||s.declared&&(doc.orientation!==1||rows.length!==s.declared.count||rows.some(r=>explicitTechnicalAlternatives.test(r.cells[1]))))return null;
  let pair:RasterProof["pair"];
  if(s.pair){
   const sets:{id:string;sha256:string;rows:Row[]}[]=[];
   for(const item of s.pair){
    let rr=rows;
    if(item.a.id!==a.id){
     const other=await readPairMember(item,src);if(!other)return null;
     const observed=both(other.passes,other.receipt.width,other.receipt.height,other.scale);
     if(!observed?.length||observed.length>20||observed.some(r=>!safeDesc(r.cells[1])||!safeQuantity(r.cells[2])||!procurementUnit(r.cells[3])))return null;
     rr=observed;
    }
    sets.push({id:item.a.id,sha256:item.a.sha256,rows:rr});
   }
   if(sets.length!==2||sets[0].rows.some(l=>sets[1].rows.some(r=>possiblySame(l.cells[1],r.cells[1]))))return null;
   pair={digest:hash(JSON.stringify([src.sourceVersion,sets.map(x=>[x.id,x.sha256,x.rows.map(r=>r.cells)])])),offset:sets[0].id===a.id?0:sets[0].rows.length,files:sets};
  }
  const fresh=await scope(org,enquiryId,src,attachmentId,db);if(!fresh||fresh.path!==s.path||fresh.filename!==s.filename||fresh.a.sha256!==a.sha256||JSON.stringify(fresh.declared)!==JSON.stringify(s.declared)||JSON.stringify(fresh.pair?.map(x=>[x.a.id,x.a.sha256,x.path,x.filename]))!==JSON.stringify(s.pair?.map(x=>[x.a.id,x.a.sha256,x.path,x.filename])))return null;
  // The original-inspection tool has its own disclosure grant. This writer proof is local only.
  return {id:a.id,sha256:a.sha256,version:src.sourceVersion,rows,image:"",frame:1,width,height,orientation:doc.orientation,...(s.declared?{declared:s.declared}:{}),...(pair?{pair}:{})};
 }catch{return null;}
}

export async function nativeDeclaredRasterApprovalSource(tx:Tx,org:string,enquiryId:string){
 if(!await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,extractedJson:{contains:'"declared":{'}}}))return true;
 const c=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});return !!c.data&&c.data.triage==="DEMAND"&&await currentDeclaredRasterSource(tx,org,enquiryId,c.data);
}
