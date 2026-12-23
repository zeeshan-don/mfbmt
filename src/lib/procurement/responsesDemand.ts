import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { procurementUnit } from "../catalog/procurementUnits";
import type {OfficeDemand} from "./responsesDemandOffice";
import type { RasterProof } from "./responsesRaster";
import {resolveOptionInventory} from "../unattended/optionInventory";
import {parseEmailAddress} from "../intake/identity";
import { checkInventoryForItem } from "../inventory/check";

type Tx=Prisma.TransactionClient;
type Current={sourceId:string;sourceVersion:string;body:string};
type Result={ok:boolean;code:string;data?:unknown;evidenceRefs:string[];recordIds:string[];retryable:boolean};
const reject=(code:string):Result=>({ok:false,code,evidenceRefs:[],recordIds:[],retryable:false});
const row=z.object({sourceLine:z.number().int().min(1).max(100000),description:z.string().min(2).max(600),quantityText:z.string().max(40),unitText:z.string().min(1).max(24)}).strict();
const batch=z.object({sourceId:z.string().min(1).max(200),sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),rows:z.array(row).min(1).max(20)}).strict();
const ids=z.object({lineIds:z.array(z.string().min(1).max(180)).min(1).max(20)}).strict();
const normalized=(s:string)=>s.trim().replace(/\s+/g," ");
const rx=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
// A conservative worklist, not an extractor: numbered or quantity-shaped source
// lines are candidates for interpretation, not product facts. Only saveBodyDemand
// may bind facts; retries reconstruct the cursor from tenant/source-bound rows.
function bodyPositions(body:string){return body.split(/\r?\n/).flatMap((line,i)=>{
  const s=line.trim(),end=/(\d(?:[\d,.]*\d)?)\s*([a-z]{1,12})[.;]?\s*$/i.exec(s),start=/^(\d(?:[\d,.]*\d)?)\s+([a-z]{1,12})\s+.+/i.exec(s);
  return /^\d{1,4}[.)]\s*[\p{L}]/u.test(s)||(end&&procurementUnit(end[2]))||(start&&procurementUnit(start[2]))?[i+1]:[];
 });}
export async function sourceWorklist(tx:Tx,org:string,enquiryId:string,src:Current,raster:RasterProof|null,office:OfficeDemand|null=null){
 const body=bodyPositions(src.body),indices=office?office.rows.map((_,i)=>i+1):raster?raster.rows.map((_,i)=>i+1):body;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true,extractedJson:true,inventoryCheckedAt:true,matchedStockJson:true},orderBy:[{lineNo:"asc"},{id:"asc"}]});
 const assigned=new Set<number>(),bodyAssigned=new Set<number>(),unchecked:string[]=[];let current=0,unknownStockCount=0;
 for(const row of rows){const e=JSON.parse(row.extractedJson??"{}");if(e.sourceVersion!==src.sourceVersion)continue;current++;
  if(!e.office&&!e.raster)bodyAssigned.add(e.sourceLine);
  if(office?e.office?.attachmentId===office.id:raster?e.raster?.attachmentId===raster.id:!e.raster&&!e.office)assigned.add(e.sourceLine);
  if(!row.inventoryCheckedAt)unchecked.push(row.id);else{const stock=JSON.parse(row.matchedStockJson??"{}");if(stock.sourceVersion===src.sourceVersion&&stock.coverage?.status==="UNKNOWN")unknownStockCount++;}}
 const pending=indices.filter(i=>!assigned.has(i)),bodyPending=office?.mixed?body.filter(i=>!bodyAssigned.has(i)):[];const groups=[...(bodyPending.length?[{sourceId:src.sourceId,lines:bodyPending.slice(0,20)}]:[]),...(pending.length?[{sourceId:office?.id??raster?.id??src.sourceId,lines:pending.slice(0,20)}]:[])];
 return {pendingSources:groups,pendingSourceLines:groups[0]?.lines??[],remainingSourceLineCount:bodyPending.length+pending.length,uncheckedLineIds:unchecked.slice(0,20),uncheckedLineCount:unchecked.length,storedRows:current,unknownStockCount,batchSize:20};
}
// The model interprets the request. This adapter only binds an exact literal pair and a full description
// back to the same current physical source line. Never infer a unit, item specification or missing count.
export async function saveBodyDemand(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown,raster:RasterProof|null=null,office:OfficeDemand|null=null):Promise<Result>{
 const p=batch.safeParse(args);if(!p.success)return reject("INVALID_ARGUMENTS");
 const image=raster?.id===p.data.sourceId&&raster.version===src.sourceVersion?raster:null;
 const doc=office?.id===p.data.sourceId&&office.version===src.sourceVersion?office:null;
 if((!doc&&!image&&p.data.sourceId!==src.sourceId)||p.data.sourceVersion!==src.sourceVersion)return reject("SOURCE_VERSION_MISMATCH");
 const seen=new Set<number>(),source=src.body.split(/\r?\n/),out:string[]=[],accepted:number[]=[],held:{sourceLine:number;code:string}[]=[];
 if(new Set(p.data.rows.map(r=>r.sourceLine)).size!==p.data.rows.length)return reject("DUPLICATE_SOURCE_LINE");
 for(const r of p.data.rows){
  const officeRow=doc?.rows[r.sourceLine-1],cell=image?.rows[r.sourceLine-1];const original=doc?officeRow?.cells.join("\t")??null:image?(cell?.cells.join("\t")??null):source[r.sourceLine-1],q=r.quantityText,u=r.unitText,d=normalized(r.description),unit=procurementUnit(u);
  const fail=(code:string)=>held.push({sourceLine:r.sourceLine,code});
  if(!original||seen.has(r.sourceLine)||original.length>1200){fail("INVALID_SOURCE_LINE");continue}seen.add(r.sourceLine);
  if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(q)||!unit||!/[A-Za-z]/.test(d)){fail("UNSUPPORTED_QUANTITY_OR_UNIT");continue}
  const quantity=Number(q.replace(/,/g,""));if(!Number.isFinite(quantity)||quantity<=0||quantity>Number.MAX_SAFE_INTEGER){fail("QUANTITY_OUT_OF_RANGE");continue}
  const physical=normalized(original);const quoted=rx(d),amount=rx(q)+"\\s*"+rx(u);
  const numbered="(?:\\d{1,4}[.)]\\s*(?=[^0-9])|[-•]\\s+)?";
  const trailing=new RegExp("^"+numbered+quoted+"(?:\\s*[-:|;]\\s*|\\s+)"+amount+"[.;]?$","u");
  const leading=new RegExp("^"+numbered+amount+"(?:\\s*[-:|;]\\s*|\\s+)"+quoted+"[.;]?$","u");
  const bound=doc?!!officeRow&&officeRow.cells[1]===d&&officeRow.cells[2]===q&&officeRow.cells[3]===u:cell?cell.cells[0]===String(r.sourceLine)&&cell.cells[1]===d&&cell.cells[2]===q&&cell.cells[3]===u:!image&&(trailing.test(physical)||leading.test(physical));
  if(!bound){fail("ROW_LITERAL_NOT_BOUND");continue}
  const sourceKey="responses:"+src.sourceId+":"+(doc?"d:"+doc.id+":":image?"a:"+image.id+":":"")+r.sourceLine;
  const label=!image&&!doc?original.trim().match(/^(\d{1,4})[.)](?=\s*[A-Za-z])/):null;
  const bodyMax=doc?.mixed?bodyPositions(src.body).reduce((n,i)=>{const x=/^(\d{1,4})[.)]\s*(?=[A-Za-z])/.exec(source[i-1].trim());return Math.max(n,x&&Number(x[1])>0?Number(x[1]):i);},0):0;
  const lineNo=doc?.mixed?bodyMax+r.sourceLine:label&&Number(label[1])>0?Number(label[1]):r.sourceLine;
  const prior=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,sourceKey},select:{id:true,description:true,quantity:true,unit:true,extractedJson:true}});
  if(prior){if(prior.description!==d||prior.quantity!==quantity||prior.unit!==unit||JSON.parse(prior.extractedJson??"{}").sourceVersion!==src.sourceVersion){fail("ROW_VERSION_CONFLICT");continue}out.push(prior.id);accepted.push(r.sourceLine);continue}
  const created=await tx.enquiryItem.create({data:{organizationId:org,enquiryId,sourceKey,lineNo,description:d,rawText:original,quantity,unit,sourceRef:doc&&officeRow?"attachment:"+doc.id+"#row="+officeRow.locator.row:image?"attachment:"+image.id+"#row="+r.sourceLine:"message:"+src.sourceId+"#L"+r.sourceLine,extractedJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,sourceId:src.sourceId,sourceLine:r.sourceLine,quantityText:q,unitText:u,descriptionEvidence:d,level:doc?"VERIFIED_OFFICE_CELLS":image?"VERIFIED_IMAGE_CELLS":"CURRENT_LINE_LITERAL",...(doc&&officeRow?{office:{attachmentId:doc.id,sha256:doc.sha256,format:doc.format,locator:officeRow.locator,rowDigest:officeRow.digest}}:{}),...(image&&cell?{raster:{attachmentId:image.id,sha256:image.sha256,role:"BUYER_RFQ_DEMAND_TABLE",cellBounds:cell.bounds,...(image.frame===1?{frame:image.frame,width:image.width,height:image.height,orientation:image.orientation}:{})}}:{})}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"},select:{id:true}});
  out.push(created.id);accepted.push(r.sourceLine);
 }
 return {ok:out.length>0,code:held.length?"SOURCE_ROWS_PARTIALLY_BOUND":"DEMAND_ROWS_STORED",data:{accepted,held},evidenceRefs:[src.sourceId],recordIds:out,retryable:false};
}
export async function readStock(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown):Promise<Result>{
 const p=ids.safeParse(args);if(!p.success||new Set(p.data.lineIds).size!==p.data.lineIds.length)return reject("INVALID_LINE_IDS");
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:p.data.lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},orderBy:{lineNo:"asc"}});
 if(rows.length!==p.data.lineIds.length||rows.some(r=>JSON.parse(r.extractedJson??"{}").sourceVersion!==src.sourceVersion))return reject("LINE_SCOPE_OR_VERSION_MISMATCH");
 const organization=await tx.organization.findUnique({where:{id:org},select:{inventoryMode:true}});
 const message=await tx.message.findFirst({where:{id:src.sourceId,organizationId:org,enquiryId},select:{fromAddress:true,enquiry:{select:{contactId:true}}}});
 const addr=parseEmailAddress(message?.fromAddress??"");
 const buyer=message?.enquiry?.contactId&&addr?await tx.contact.findFirst({where:{id:message.enquiry.contactId,organizationId:org,kind:"CUSTOMER",email:{equals:addr,mode:"insensitive"}},select:{id:true}}):null;
 const policy=buyer?await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{organizationId:true,escalationJson:true}}):null;
 // All active lines participate in duplicate-SKU exclusion, even when the model requests one sub-batch.
 const all=policy?await tx.enquiryItem.findMany({where:{enquiryId,organizationId:org,retiredAt:null},select:{id:true,description:true,quantity:true,unit:true}}):[];
 const briefs=all.filter(b=>b.quantity!=null&&b.unit).map(b=>({lineId:b.id,description:b.description,quantity:b.quantity!,unit:b.unit!}));
 const lines=[];
 for(const r of rows){
  const o=await checkInventoryForItem(r.id);
  const known=organization?.inventoryMode!=="SOURCING_FIRST"&&!o.stale&&!!o.matchedProductId&&["EXACT","EQUIVALENT"].includes(o.matchStatus??"")&&["AVAILABLE","PARTIAL","NONE"].includes(o.status);
  const status=known?(o.status==="AVAILABLE"?"CONFIRMED_COVERED":o.status==="PARTIAL"?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT"):"UNKNOWN";
  let evidence={id:r.id,status,fromStock:known?o.fromStock:null,toSource:known?o.toSource:null,productId:o.matchedProductId,match:o.matchStatus as string|null,reason:o.note,checkedAt:new Date().toISOString(),basis:known?"PHYSICAL_MATCH":"UNKNOWN"};
  const brief=briefs.find(b=>b.lineId===r.id);
  if(!known&&policy&&brief&&addr){
   const now=new Date(),provisional=await resolveOptionInventory(tx,{organizationId:org,buyerAddress:addr,brief,briefs,policy,now,stored:{inventoryStatus:"UNCHECKED",quantityFromStock:0,quantityToSource:null,matchedProductId:null,stockMatchStatus:null,checkedAt:null,stale:false}});
   if(provisional.matchedProductId&&provisional.stockMatchStatus==="EXACT"&&!provisional.stale&&provisional.checkedAt&&["AVAILABLE","PARTIAL","NONE"].includes(provisional.inventoryStatus)){
    evidence={...evidence,status:provisional.inventoryStatus==="AVAILABLE"?"CONFIRMED_COVERED":provisional.inventoryStatus==="PARTIAL"?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT",fromStock:provisional.quantityFromStock,toSource:provisional.quantityToSource,productId:provisional.matchedProductId,match:provisional.stockMatchStatus,reason:"Fresh warehouse ledger for the buyer's configured wording/unit/SKU; planning only, not an allocation or a price.",basis:"BUYER_CONFIGURED_SKU_INFORMATIONAL"};
   }
  }
  await tx.enquiryItem.updateMany({where:{id:r.id,enquiryId,organizationId:org,retiredAt:null},data:{inventoryStatus:known?o.status:"UNCHECKED",inventoryCheckedAt:new Date(evidence.checkedAt),stockIsStale:o.stale,stockMatchStatus:o.matchStatus,matchedProductId:known?o.matchedProductId:null,quantityFromStock:known?o.fromStock:0,quantityToSource:known&&o.toSource!=null?o.toSource:0,matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,coverage:evidence})}});
  lines.push(evidence);
 }
 return {ok:true,code:"INVENTORY_OBSERVED",data:{lines},recordIds:rows.map(r=>r.id),evidenceRefs:[src.sourceId],retryable:false};
}
