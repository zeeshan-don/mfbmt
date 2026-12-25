import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import {readIntactLocalRaster,nativeTableLanguagePath} from "../workflow/retainedTableObservation";
import {authoredSingleCardLiterals,corroborateClosedMaterialCard} from "../workflow/singleCardDemand";
import {authorizeCaseOriginalSelection,caseOriginalGrantKey} from "./caseOriginalEvidence";
import {caseRequestSource} from "./responsesAgent";
import {parseJson} from "../json";
import {procurementUnit} from "../catalog/procurementUnits";
import {z} from "zod";
type Tx=Prisma.TransactionClient;
type Source={sourceId:string;sourceVersion:string;body:string;hasQuotedHistory?:boolean;allowImageProcessing?:boolean;allowDocumentProcessing?:boolean;attachments?:{id:string;sha256:string;bytes:number;mediaType:string}[]};
const hash=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const proposal=z.object({sourceId:z.string(),sourceVersion:z.string(),rows:z.tuple([z.object({sourceLine:z.literal(1),description:z.string(),quantityText:z.string(),unitText:z.string()}).strict()])}).strict();
export type NativeCardProof={id:string;sha256:string;version:string;byteLength:number;bodySha256:string;cardTextSha256:string;cardUnit:string;materialNumber:string;description:string;quantityText:string;unitText:string;filename:string;idSourceLine:number;descriptionSourceLine:number;amountSourceLine:number;roleSourceLine:number;method:"DUAL_LOCAL_CLOSED_CARD"};
// Exact original, independent approved inspection, and current source authority;
// a closed card must be the sole named original, never one fragment of a packet.
async function scope(tx:Tx,org:string,enquiryId:string,src:Source,id:string){
 if(!src.allowImageProcessing||src.hasQuotedHistory||src.attachments?.length!==1)return null;
 const literals=authoredSingleCardLiterals(src.body);if(!literals)return null;
 const actual=(await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0})).data;
 const a=actual?.attachments[0];if(!actual||actual.triage!=="DEMAND"||!actual.allowImageProcessing||actual.hasQuotedHistory||actual.attachments.length!==1||actual.sourceId!==src.sourceId||actual.sourceVersion!==src.sourceVersion||actual.body!==src.body||!a||a.id!==id||a.sha256!==src.attachments[0].sha256||a.bytes!==src.attachments[0].bytes||a.bytes>2000000||!["image/png","image/jpeg"].includes(a.mediaType))return null;
 const msg=await tx.message.findFirst({where:{organizationId:org,id:src.sourceId,enquiryId,channel:"EMAIL",direction:"INBOUND",bodyRetained:true,skipReason:null},select:{body:true,bodyHash:true}});if(!msg||msg.body!==src.body||msg.bodyHash!==hash(src.body))return null;
 const grant=await authorizeCaseOriginalSelection(org,enquiryId,actual,a,tx);if(!grant||grant.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||grant.filename.toLowerCase()!==literals.filename.toLowerCase())return null;
 const state=parseJson<{history?:{event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[]}>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}}))?.value??null,{});
 if(!state.history?.some(r=>r.event===src.sourceId&&r.version===src.sourceVersion&&r.action==="inspect_original_attachment"&&r.code==="ORIGINAL_RASTER_EVIDENCE"&&r.ok&&r.refs.length===1&&r.refs[0]===a.id))return null;
 return {a,grant,literals};
}
// Unlike a demand table, quantity belongs to the authored mail. Inspect every
// word in each full-image OCR pass and never manufacture image cell bounds.
function wholeCardText(tsv:string,w:number,h:number){
 if(!tsv||tsv.length>1000000)return null;const lines=tsv.trimEnd().split(/\r?\n/);if(lines[0].startsWith("level\t"))lines.shift();let page=false;
 const words:{t:string;x:number;y:number;w:number;h:number;score:number}[]=[];
 for(const l of lines){const f=l.split("\t");if(f.length<11||f[1]!=="1"||!["1","2","3","4","5"].includes(f[0]))return null;const [x,y,ww,hh]=f.slice(6,10).map(Number);
  if(f[0]==="1"){if(page||x!==0||y!==0||ww!==w||hh!==h)return null;page=true;continue;}if(!page)return null;if(f[0]!=="5")continue;
  const t=f[11],score=Number(f[10]);if(f.length!==12||!t||!Number.isFinite(score)||score<65||score>100||t.length>125||![x,y,ww,hh].every(Number.isSafeInteger)||x<0||y<0||ww<1||hh<5||x+ww>w||y+hh>h||words.length>=100)return null;words.push({t,x,y,w:ww,h:hh,score});
 }
 if(!page||!words.length||words.reduce((n,v)=>n+v.score,0)/words.length<90)return null;
 const groups:(typeof words)[]=[];for(const v of words.sort((a,b)=>(a.y+a.h/2)-(b.y+b.h/2)||a.x-b.x)){const g=groups.at(-1),first=g?.[0];if(!first||Math.abs((first.y+first.h/2)-(v.y+v.h/2))>Math.min(first.h,v.h)*.45)groups.push([v]);else g!.push(v);}
 if(groups.length!==4)return null;return groups.map(g=>g.sort((a,b)=>a.x-b.x).map(v=>v.t).join(" ")).join("\n");
}
export async function proveNativeNamedCard(org:string,enquiryId:string,src:Source,id:string,args:unknown):Promise<NativeCardProof|null>{
 try{const p=proposal.safeParse(args);if(!p.success||p.data.sourceId!==id||p.data.sourceVersion!==src.sourceVersion)return null;const s=await scope(db,org,enquiryId,src,id);if(!s)return null;
  const {a,grant}=s,doc=await readIntactLocalRaster({id:a.id,messageId:src.sourceId,sha256:a.sha256,sizeBytes:a.bytes,storagePath:grant.path},readAttachment,a.mediaType==="image/png"?"PNG":"JPEG",nativeTableLanguagePath(),true,true);
  if(!doc||doc.orientation!==1||doc.receipt.width<320||doc.receipt.height<120||doc.passes.length!==2||doc.passes[0].profile!=="native-card-auto"||doc.passes[1].profile!=="native-card-block"||doc.receipt.originalFrameCount!==1||hash(doc.original)!==a.sha256)return null;
  const [one,two]=doc.passes.map(p=>wholeCardText(p.tsv,Math.round(doc.receipt.width*doc.scale),Math.round(doc.receipt.height*doc.scale)));if(!one||one!==two)return null;
  const proof=corroborateClosedMaterialCard(src.body,grant.filename,one),r=p.data.rows[0];if(!proof||proof.cardUnit===null||r.description!==proof.description||r.quantityText!==proof.quantityText||r.unitText!==proof.unitText)return null;
  return {...proof,cardUnit:proof.cardUnit,id:a.id,sha256:a.sha256,version:src.sourceVersion,byteLength:a.bytes,bodySha256:hash(src.body),cardTextSha256:hash(one),method:"DUAL_LOCAL_CLOSED_CARD"};
 }catch{return null;}
}
export function nativeCardProofMatches(src:Source,proof:NativeCardProof){
 const l=authoredSingleCardLiterals(src.body),a=src.attachments?.[0];if(!l||!a||src.attachments?.length!==1||src.hasQuotedHistory||proof.method!=="DUAL_LOCAL_CLOSED_CARD"||proof.version!==src.sourceVersion||proof.bodySha256!==hash(src.body)||proof.id!==a.id||proof.sha256!==a.sha256||proof.byteLength!==a.bytes||!/^[a-f0-9]{64}$/.test(proof.cardTextSha256)||proof.cardUnit!==procurementUnit(l.unitText))return false;
 return Object.entries(l).every(([k,v])=>proof[k as keyof NativeCardProof]===v);
}
export async function verifyNativeCardWrite(tx:Tx,org:string,enquiryId:string,src:Source,proof:NativeCardProof){
 if(!nativeCardProofMatches(src,proof))return false;const s=await scope(tx,org,enquiryId,src,proof.id);if(!s)return false;try{const b=await readAttachment(s.grant.path);return b.length===proof.byteLength&&hash(b)===proof.sha256;}catch{return false;}
}

// Recheck an already bound card before any current source-dependent tool or
// approval. This deliberately does not invoke caseRequestSource recursively.
export async function currentNativeCardSource(tx:Tx,org:string,enquiryId:string,src:Source){
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,OR:[{sourceKey:{contains:":card:"}},{extractedJson:{contains:'"level":"VERIFIED_AUTHORED_CARD"'}}]},take:2});
 if(!rows.length)return true;if(rows.length!==1||!src.allowImageProcessing||await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null}})!==1)return false;
 const r=rows[0],p=parseJson<{cardDemand?:NativeCardProof;sourceVersion?:string}>(r.extractedJson,{}),card=p.cardDemand;if(!card||p.sourceVersion!==src.sourceVersion||!nativeCardProofMatches(src,card)||r.description!==card.description||r.quantity!==Number(card.quantityText)||r.unit!==procurementUnit(card.unitText)||r.sourceKey!=="responses:"+src.sourceId+":card:"+card.id||r.rawText!==src.body||r.sourceRef!=="message:"+src.sourceId+"#L"+card.descriptionSourceLine+"-L"+card.amountSourceLine)return false;
 const grant=await tx.appSetting.findFirst({where:{organizationId:org,key:caseOriginalGrantKey(src.sourceId)}}),g=parseJson<{processor?:string;sourceVersion?:string;attachments?:{id:string;sha256:string;scope:string}[]}>(grant?.value??null,{});
 if(g.processor!=="OPENAI_RESPONSES"||g.sourceVersion!==src.sourceVersion||g.attachments?.length!==1||g.attachments[0].id!==card.id||g.attachments[0].sha256!==card.sha256||g.attachments[0].scope!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return false;
 const file=await tx.attachment.findFirst({where:{organizationId:org,enquiryId,messageId:src.sourceId,id:card.id,sha256:card.sha256,sizeBytes:card.byteLength,supplierReplyId:null,acceptanceReviewId:null},select:{filename:true,storagePath:true,mimeType:true,detectedMime:true,failureCode:true}});
 if(!file||file.failureCode||file.filename.toLowerCase()!==card.filename.toLowerCase()||file.mimeType!==src.attachments?.[0]?.mediaType||file.detectedMime&&file.detectedMime!==file.mimeType||keyBelongsToOrganization(file.storagePath,org).ownership!=="owned")return false;
 try{const raw=await readAttachment(file.storagePath);return raw.length===card.byteLength&&hash(raw)===card.sha256;}catch{return false;}
}
export async function nativeCardApprovalSource(tx:Tx,org:string,enquiryId:string){
 if(!await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,OR:[{sourceKey:{contains:":card:"}},{extractedJson:{contains:'"level":"VERIFIED_AUTHORED_CARD"'}}]}}))return true;
 const current=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});return !!current.data&&current.data.triage==="DEMAND"&&await currentNativeCardSource(tx,org,enquiryId,current.data);
}
