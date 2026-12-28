import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma, EnquiryItem } from "@prisma/client";
import { procurementUnit, procurementTableUnit } from "../catalog/procurementUnits";
import type {OfficeDemand} from "./responsesDemandOffice";
import {soleBuyerWorkbookCover} from "./buyerOfficeRequestScope";
import {bindNewWorkbookQuantity,storedWorkbookQuantityMatches} from "./workbookQuantityProof";
import type { RasterProof } from "./responsesRaster";
import {nativeCardProofMatches,verifyNativeCardWrite,type NativeCardProof} from "./nativeSingleCardDemand";
import {resolveOptionInventory} from "../unattended/optionInventory";
import {parseEmailAddress} from "../intake/identity";
import { checkInventoryForItem } from "../inventory/check";
import {parsePlaintextDemandTable} from "./responsesPlaintextTable";
import { buildIndustrialSpec } from "../catalog/industrialSpec";
import {ambiguousOrderQuantityReason} from "../intake/orderQuantityNotation";
import {inlineQuantifiedRequest,inlineAuthoredOrderRows,inlineLiteralTechnicalFields,type InlineRequestRow} from "./inlineQuantifiedDemand";
import {ambiguousInlineOrderQuantities} from "../intake/orderQuantityNotation";
import {SOURCE_FIRST_BASIS,sourceFirstDemand,sourceFirstSourcingIntent} from "./sourceFirstCoverage";

type Tx=Prisma.TransactionClient;
type Current={sourceId:string;sourceVersion:string;body:string;subject?:string;hasQuotedHistory?:boolean;nativeBodyTableVerified?:boolean;allowImageProcessing?:boolean;allowDocumentProcessing?:boolean;repairResearchOnly?:string|null;attachments?:{id:string;sha256:string;bytes:number;mediaType:string}[]};
type Result={ok:boolean;code:string;data?:unknown;evidenceRefs:string[];recordIds:string[];retryable:boolean};
const reject=(code:string):Result=>({ok:false,code,evidenceRefs:[],recordIds:[],retryable:false});
const row=z.object({sourceLine:z.number().int().min(1).max(100000),description:z.string().min(2).max(600),quantityText:z.string().max(40),unitText:z.string().max(24)}).strict();
const batch=z.object({sourceId:z.string().min(1).max(200),sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),rows:z.array(row).min(1).max(20)}).strict();
const ids=z.object({lineIds:z.array(z.string().min(1).max(180)).min(1).max(20)}).strict();
const normalized=(s:string)=>s.trim().replace(/\s+/g," ");
const rx=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
// A conservative worklist, not an extractor: numbered or quantity-shaped source
// lines are candidates for interpretation, not product facts. Only saveBodyDemand
// may bind facts; retries reconstruct the cursor from tenant/source-bound rows.
type BodyContinuation={sourceLine:number;text:string};
type TableProof=ReturnType<typeof parsePlaintextDemandTable>["rows"][number];
type GenericQuantity={quantityText:string;unitText:string;quantityAmbiguous?:true};
type BodyRowScope={qualifiers:BodyContinuation[];ambiguous:boolean;table?:TableProof;inline?:InlineRequestRow;numberedQuantity?:GenericQuantity};
function bodyCandidate(line:string){
 const s=line.trim();
 if(/^\d{1,4}[.)]\s*[\p{L}]/u.test(s))return true;
 // The previous worklist only recognized letters. The literal binder also allows catalog units such as
 // M2 and multiword names, so check possible bounded amount/unit splits against the same unit validator.
 const numberPattern=/\d(?:[\d,.]*\d)?/g;
 for(const m of s.matchAll(numberPattern)){
  const suffix=s.slice(m.index!+m[0].length).trim().replace(/[.;]$/,"");
  if(suffix.length<=24&&procurementUnit(suffix))return true;
 }
 const leading=/^(?:[-\u0007]\s+)?\d(?:[\d,.]*\d)?\s*/.exec(s);
 if(!leading)return false;
 const after=s.slice(leading[0].length);
 for(let i=1;i<=Math.min(24,after.length-1);i++){
  const rest=after.slice(i);
  if(/^(?:\s*[-:|;\u2013\u2014]\s*|\s+)\S/.test(rest)&&procurementUnit(after.slice(0,i)))return true;
 }
 return false;
}
/** The numbered trailing form supplies its own literal quantity token. Only
 * these independently delimited amount/unit tokens may lend locale evidence
 * to another such row; dimensions, prices and qualifiers cannot. */
function numberedTrailingQuantity(line:string):GenericQuantity|undefined{
 const prefix=/^\s*\d{1,4}[.)](?:\s+(?=\S)|(?=[\p{L}]))/u.exec(line);if(!prefix)return;
 const authored=line.slice(prefix[0].length),found:GenericQuantity[]=[];
 for(const m of authored.matchAll(/\d(?:[\d,.]*\d)?/g)){
  const before=authored.slice(0,m.index),unitText=authored.slice(m.index!+m[0].length).trim().replace(/[.;]$/,"");
  if(!/[\p{L}]/u.test(before)||!/(?:\s|[-:|;\u2013\u2014])$/.test(before)||unitText.length>24||!procurementUnit(unitText)||!/^\d+(?:[.,]\d+)*$/.test(m[0]))continue;
  found.push({quantityText:m[0],unitText});
 }
 return found.length===1?found[0]:undefined;
}
// Direct qualifier labels are structural hints only; never infer a component amount or convert it into an order quantity.
// Only consecutive, expressly related, authored lines are eligible. A blank, new item, header, signature or quote ends the scope.
const bodyQualifier=/^(?:(?:note\s*:\s*)?(?:includes?|including|contains?|comprises?|comprising|consists?\s+of|consisting\s+of)\b|(?:complete\s+)?with\b|notes?\s*:|(?:component(?:s|\s+count)?|composition|material(?:\s+(?:grade|specification))?|(?:technical\s+)?specification(?:s)?|dimensions?|size|grade|coating|finish|thread(?:\s+(?:size|pitch|length|type))?|(?:inner|outer)\s+diameter|thickness|pack\s+(?:size|contents)|(?:nut|bolt|washer|screw)\s+(?:quantity|count|material|grade))\s*:)/iu;
const bodyBoundary=/^(?:[>]|[-_]{3,}|(?:from|sent|to|cc|subject|forwarded message|original message|previous message|attachment(?:s)?|signature|terms(?: and conditions)?|delivery|shipping|payment|price|total)\s*:|(?:regards|sincerely|best regards|thanks(?: and regards)?)\b|on\s+.+\s+wrote:)/i;
const untrustedQualifier=/@|https?:|\b(?:ignore|override|password|recipient|bank account|payment instructions|send to)\b/i;
const technicalNote=/\b(?:galvani[sz]\w*|coating|finish|thread(?:ed|s)?|strength|grade|material|diameter|thickness|dimensions?|(?:ISO|ASTM|DIN|ASME)\s+\w+|(?:bolt|nut|washer|gasket|screw|component)s?\b)\b/i;
const administrativeNote=/\b(?:delivery|shipping|payment|price|discount|vat|address|quotation|approval|invoice|lead time|terms)\b/i;
function qualifierAmbiguous(q:string){
 if(untrustedQualifier.test(q)||/[:;]$/.test(q))return true;
 if(/^notes?\s*:/i.test(q))return administrativeNote.test(q)||!technicalNote.test(q);
 if(/^(?:complete\s+)?with\b/i.test(q))return administrativeNote.test(q)||!(/^(?:complete\s+)?with\s+(?:\d+(?:[.,]\d+)?\s+\p{L}+|matching\s+\p{L}+|(?:all\s+)?(?:required|necessary)\s+\p{L}+)/iu.test(q)||technicalNote.test(q));
 return false;
}
function bodyScopes(body:string,hasQuotedHistory=false,nativeBodyTableVerified=false){
 const lines=body.split(/\r?\n/),anchors=new Map<number,BodyRowScope>(),continuations=new Set<number>(),continuationOwner=new Map<number,number>();
 const table=parsePlaintextDemandTable(body,{hasQuotedHistory,nativeBodyTableVerified}),claimed=new Set(table.claimedLines);
 for(const row of table.rows)anchors.set(row.sourceLine,{qualifiers:[],ambiguous:row.description.length>600,table:row});
 for(const line of table.unresolved)anchors.set(line,{qualifiers:[],ambiguous:true});
 for(const entry of table.ownerByLine)if(entry.sourceLine!==entry.owner){continuations.add(entry.sourceLine);continuationOwner.set(entry.sourceLine,entry.owner);}
 const scopedInline=table.scope==="none"?inlineAuthoredOrderRows(body):null;
 const single=table.scope==="none"&&(!scopedInline||!hasQuotedHistory&&scopedInline.length===1&&scopedInline[0].kind==="unresolved")?inlineQuantifiedRequest(body,hasQuotedHistory):null;
 for(const inline of single?.kind==="verified"?[single]:scopedInline??(single?[single]:[])){const line=inline.kind==="verified"?inline.row.sourceLine:inline.sourceLine;anchors.set(line,{qualifiers:[],ambiguous:inline.kind!=="verified",...(inline.kind==="verified"?{inline:inline.row}:{})});}
 // Claimed table headers, cells and continuation lines never fall back to the single-line binder.

 for(let i=0;i<lines.length;i++){
  const text=lines[i].trim();if(anchors.has(i+1)||claimed.has(i+1)||continuations.has(i+1)||bodyBoundary.test(text))continue;
  // An explicitly labelled qualifier without a current order-line anchor is unresolved evidence, not its own item.
  const candidate=bodyCandidate(lines[i]);
  if(bodyQualifier.test(text)&&(!candidate||/^(?:note\s*:\s*)?(?:includes?|including|contains?|comprises?|comprising|consists?\s+of|consisting\s+of|with|complete\s+with|notes?)\b/i.test(text))){anchors.set(i+1,{qualifiers:[],ambiguous:true});continue;}
  if(!candidate)continue;
  const scope:BodyRowScope={qualifiers:[],ambiguous:false,...(table.scope==="none"?{numberedQuantity:numberedTrailingQuantity(lines[i])}:{})};
  for(let j=i+1;j<lines.length;j++){
   const q=lines[j].trim();if(claimed.has(j+1)||!q||/^\d{1,4}[.)](?:\s+\S|[\p{L}])/u.test(q)||!bodyQualifier.test(q)||bodyBoundary.test(q))break;
   continuations.add(j+1);continuationOwner.set(j+1,i+1);
   if(scope.qualifiers.length>=8||q.length>600||qualifierAmbiguous(q)){scope.ambiguous=true;break;}
   scope.qualifiers.push({sourceLine:j+1,text:normalized(q)});
  }
  anchors.set(i+1,scope);
 }
 const numbered=[...anchors.values()].filter(s=>!s.ambiguous&&!!s.numberedQuantity).map(s=>s.numberedQuantity!);
 const ambiguous=ambiguousInlineOrderQuantities(numbered.map(r=>r.quantityText+" "+r.unitText).join("\n"));
 for(const q of numbered)if(ambiguous.some(a=>a.raw===q.quantityText&&a.unit===procurementUnit(q.unitText)))q.quantityAmbiguous=true;
 return {anchors:new Map([...anchors].sort(([a],[b])=>a-b)),continuations,continuationOwner,claimed};
}
function bodyPositions(body:string,hasQuotedHistory=false,nativeBodyTableVerified=false){return [...bodyScopes(body,hasQuotedHistory,nativeBodyTableVerified).anchors.keys()];}
function validTableProof(scope:TableProof,proof:unknown){
 if(!proof||typeof proof!=="object")return false;
 const p=proof as Partial<TableProof>;
 return p.sourceLine===scope.sourceLine&&p.headerLine===scope.headerLine&&p.unitSpan?.sourceLine===scope.unitSpan.sourceLine&&p.unitSpan.from===scope.unitSpan.from&&p.unitSpan.to===scope.unitSpan.to&&p.quantitySpan?.sourceLine===scope.quantitySpan.sourceLine&&p.quantitySpan.from===scope.quantitySpan.from&&p.quantitySpan.to===scope.quantitySpan.to&&p.description===scope.description&&p.quantityText===scope.quantityText&&p.unitText===scope.unitText&&p.rawText===scope.rawText&&Array.isArray(p.sourceLines)&&p.sourceLines.length===scope.sourceLines.length&&scope.sourceLines.every((n,i)=>p.sourceLines![i]===n)&&p.orderDescription===scope.orderDescription&&p.technicalNote===scope.technicalNote&&p.quantityAmbiguous===scope.quantityAmbiguous&&p.unitUnresolved===scope.unitUnresolved&&JSON.stringify(p.originalColumns??[])===JSON.stringify(scope.originalColumns??[])&&JSON.stringify(p.technicalConflicts??[])===JSON.stringify(scope.technicalConflicts??[]);
}
function matchesTableValues(scope:BodyRowScope|undefined,row:{description:string;quantity:number|null;unit:string|null}){
 const table=scope?.table,inl=scope?.inline;
 if(scope?.numberedQuantity?.quantityAmbiguous)return row.quantity===null&&row.unit===procurementUnit(scope.numberedQuantity.unitText);
 if(inl)return row.description===inl.description&&row.quantity===(inl.quantityAmbiguous?null:Number(inl.quantityText.replace(/,/g,"")))&&row.unit===procurementUnit(inl.unitText);
 return !table||(row.description===table.description&&row.quantity===(table.quantityAmbiguous?null:Number(table.quantityText.replace(/,/g,"")))&&row.unit===procurementTableUnit(table.unitText));
}
function validStoredBodyProof(scope:BodyRowScope|undefined,proof:unknown,tableProof?:unknown,inlineProof?:unknown){
 if(!scope)return !tableProof;
 if(scope.ambiguous)return false;
 if(scope.table)return validTableProof(scope.table,tableProof);
 if(scope.inline)return JSON.stringify(scope.inline)===JSON.stringify(inlineProof)&&!tableProof;
 if(tableProof)return false;
 if(!scope.qualifiers.length)return !Array.isArray(proof)||proof.length===0;
 return Array.isArray(proof)&&proof.length===scope.qualifiers.length&&scope.qualifiers.every((q,i)=>proof[i]?.sourceLine===q.sourceLine&&proof[i]?.text===q.text);
}
export async function sourceWorklist(tx:Tx,org:string,enquiryId:string,src:Current,raster:RasterProof|null,office:OfficeDemand|null=null){
 const bodyScope=bodyScopes(src.body,src.hasQuotedHistory,src.nativeBodyTableVerified),body=[...bodyScope.anchors.keys()],indices=office?office.rows.map((_,i)=>i+1):raster?raster.rows.map((_,i)=>i+1):body;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},orderBy:[{lineNo:"asc"},{id:"asc"}]});
 const assigned=new Set<number>(),bodyAssigned=new Set<number>(),legacyContinuationOwners=new Set<number>(),unchecked:string[]=[];let current=0,unknownStockCount=0;
 const sourceMode=rows.some(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.basis===SOURCE_FIRST_BASIS)?(await tx.organization.findUnique({where:{id:org},select:{inventoryMode:true}}))?.inventoryMode:null;
 const unknownPhysical=(row:EnquiryItem,stock:{sourceVersion?:string;coverage?:{status?:string;basis?:string}})=>stock.sourceVersion===src.sourceVersion&&stock.coverage?.status==="UNKNOWN"&&!sourceFirstSourcingIntent(row,{org,enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,inventoryMode:sourceMode});
 const pairAssigned=new Map<string,Set<number>>();
 for(const row of rows){const e=JSON.parse(row.extractedJson??"{}");if(e.sourceVersion!==src.sourceVersion)continue;current++;
  if(e.cardDemand){
   const card=e.cardDemand as NativeCardProof;
   if(!nativeCardProofMatches(src,card)||row.description!==card.description||row.quantity!==Number(card.quantityText)||row.unit!==procurementUnit(card.unitText))continue;
   for(const n of body){assigned.add(n);bodyAssigned.add(n);}
   if(!row.inventoryCheckedAt)unchecked.push(row.id);else{const stock=JSON.parse(row.matchedStockJson??"{}");if(unknownPhysical(row,stock))unknownStockCount++;}continue;
  }
  const legacyOwner=!e.office&&!e.raster?bodyScope.continuationOwner.get(e.sourceLine):undefined;if(legacyOwner)legacyContinuationOwners.add(legacyOwner);
  const claimed=bodyScope.claimed.has(e.sourceLine);
  const bodyProof=!legacyOwner&&!e.office&&!e.raster&&(!claimed||bodyScope.anchors.has(e.sourceLine))&&validStoredBodyProof(bodyScope.anchors.get(e.sourceLine),e.bodyContinuationLines,e.bodyTableProof,e.inlineRequestProof)&&matchesTableValues(bodyScope.anchors.get(e.sourceLine),row);
  if(bodyProof)bodyAssigned.add(e.sourceLine);
  const officeRow=office?.rows[e.sourceLine-1],packetRow=office?.packetScoped?officeRow:null;
  const packetBound=!office?.packetScoped||!!packetRow&&e.office?.sha256===office.sha256&&e.office?.rowDigest===packetRow.digest&&row.description===(packetRow.packetItem?.description??packetRow.cells[1])&&row.quantity===(packetRow.quantityUnstated?null:Number(packetRow.cells[2]))&&row.unit===procurementUnit(packetRow.cells[3]);
  if(office?!!officeRow&&e.office?.attachmentId===office.id&&e.office.sha256===office.sha256&&e.office.rowDigest===officeRow.digest&&packetBound:raster?e.raster?.attachmentId===raster.id:bodyProof)assigned.add(e.sourceLine);
  if(raster?.pair&&e.raster?.pairDigest===raster.pair.digest){
   const f=raster.pair.files.find(x=>x.id===e.raster?.attachmentId&&x.sha256===e.raster?.sha256),proof=f?.rows[e.sourceLine-1];
   if(f&&proof&&row.description===proof.cells[1]&&row.quantity===Number(proof.cells[2].replace(/,/g,""))&&row.unit===procurementUnit(proof.cells[3])){
    const set=pairAssigned.get(f.id)??new Set<number>();set.add(e.sourceLine);pairAssigned.set(f.id,set);
   }
  }
  if((claimed||bodyScope.anchors.get(e.sourceLine)?.inline)&&!e.office&&!e.raster&&!bodyProof)continue;
  if(!row.inventoryCheckedAt)unchecked.push(row.id);else{const stock=JSON.parse(row.matchedStockJson??"{}");if(unknownPhysical(row,stock))unknownStockCount++;}}
 for(const owner of legacyContinuationOwners){bodyAssigned.delete(owner);if(!office&&!raster)assigned.delete(owner);}
 const pending=indices.filter(i=>!assigned.has(i)),bodyPending=office?.mixed?body.filter(i=>!bodyAssigned.has(i)):[];const groups=[...(bodyPending.length?[{sourceId:src.sourceId,lines:bodyPending.slice(0,20)}]:[]),...(pending.length?[{sourceId:office?.id??raster?.id??src.sourceId,lines:pending.slice(0,20),...(office?.format==="XLSX"&&(!src.body.trim()||soleBuyerWorkbookCover(src))?{worksheetRows:pending.slice(0,20).map(i=>office.rows[i-1].locator.row)}:{})}]:[])];
 if(raster?.pair){
  const both=raster.pair.files.map(f=>({sourceId:f.id,lines:f.rows.map((_,i)=>i+1).filter(n=>!pairAssigned.get(f.id)?.has(n))})).filter(g=>g.lines.length>0);
  return {pendingSources:both,pendingSourceLines:both[0]?.lines??[],remainingSourceLineCount:both.reduce((n,g)=>n+g.lines.length,0),uncheckedLineIds:unchecked.slice(0,20),uncheckedLineCount:unchecked.length,storedRows:current,unknownStockCount,batchSize:20};
 }
 return {pendingSources:groups,pendingSourceLines:groups[0]?.lines??[],remainingSourceLineCount:bodyPending.length+pending.length,uncheckedLineIds:unchecked.slice(0,20),uncheckedLineCount:unchecked.length,storedRows:current,unknownStockCount,batchSize:20};
}
// The model interprets the request. This adapter only binds an exact literal pair and a full description
// back to the same current physical source line. Never infer a unit, item specification or missing count.

/**
 * Extracts source-evidenced manufacturer/brand, partNumber, and model strictly
 * from explicit labels/tokens present in the bound demand line and its direct
 * authored qualifiers. Zero manufacturer-specific hardcoding.
 */
export function extractEvidencedLineIdentity(description: string, rawText: string): {
  brand: string | null;
  manufacturer: string | null;
  partNumber: string | null;
  model: string | null;
  industrialSpecJson: string | null;
} {
  const combined = [description, rawText].filter(Boolean).join("\n");
  const cleanVal = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const trimmed = raw
      .replace(/\s+(?:p\/n|part\s*(?:no\.?|number)|model\s*(?:no\.?)?|qty|quantity|size|grade|material|spec(?:ification)?s?)\b.*$/i, "")
      .replace(/[\s,;:|\/-]+$/, "")
      .trim();
    if (trimmed.length < 2 || trimmed.length > 60) return null;
    if (/^(?:unknown|not\s+stated|n\/?a|none|tbd|any|standard|-+)$/i.test(trimmed)) return null;
    return trimmed;
  };
  const mfrMatch =
    combined.match(/\b(?:manufacturer|mfr|make|brand|oem)\s*[:=]\s*([A-Za-z0-9&.,' \/-]{2,60}?)(?=[,;\r\n]|\s+(?:p\/n|part\s*(?:no\.?|number)|model\b|qty\b|quantity\b)|$)/i)?.[1] ??
    combined.match(/(?:^|[,;|\r\n]\s*)([A-Z][A-Z0-9&.'-]*(?:\s+(?:AND|&|[A-Z][A-Z0-9&.'-]*)){0,4})\s+(?=P\/N\b|PART\s*(?:NO\.?|NUMBER)\b)/)?.[1];
  const manufacturer = cleanVal(mfrMatch);
  const partMatch =
    combined.match(/\b(?:p\/n|part\s*(?:no\.?|number)|mfr\s*(?:part\s*)?(?:no\.?|number)|manufacturer\s*(?:part\s*)?(?:no\.?|number)|cat(?:alog(?:ue)?)?\s*(?:no\.?|number))\s*[:#=-]?\s*([A-Z0-9][A-Z0-9./_-]{1,40})/i)?.[1] ??
    combined.match(/\b\d{1,3}(?:-\d{2,6}){2,3}[A-Z]?\b/)?.[0];
  const partNumber = partMatch ? partMatch.trim().toUpperCase() : null;
  const modelMatch = combined.match(/\bmodel\s*(?:no\.?)?\s*[:#=-]?\s*([A-Za-z0-9][A-Za-z0-9./_-]{1,40})/i)?.[1];
  const model = modelMatch ? modelMatch.trim() : null;
  const attrs: Record<string, string> = {};
  if (manufacturer) attrs.manufacturer = manufacturer;
  if (partNumber) attrs.partNumber = partNumber;
  if (model) attrs.model = model;
  const industrialSpecJson = Object.keys(attrs).length > 0
    ? JSON.stringify(buildIndustrialSpec("Industrial Spares", attrs, { source: "EXTRACTED" }))
    : null;
  return { brand: manufacturer, manufacturer, partNumber, model, industrialSpecJson };
}
/** Only a current, exact, unconfirmed native machine row may have its prior
 * comma-quantity guess cleared. The native lease transaction already holds the
 * enquiry commercial lock; no competing commercial work may be present. */
async function repairInlineAmount(tx:Tx,org:string,enquiryId:string,src:Current,prior:EnquiryItem,inline:InlineRequestRow){
 if(!inline.quantityAmbiguous||prior.retiredAt||prior.specSource!=="EXTRACTED"||prior.specConfirmedAt||!["PENDING","NEEDS_REVIEW"].includes(prior.reviewStatus)||prior.approvedOfferId||prior.sourcingStatus!=="NOT_STARTED"||prior.quantity===null||prior.quantityFromStock!==0||prior.matchedProductId||prior.inventoryStatus!=="UNCHECKED"||prior.description!==inline.description||prior.unit!==procurementUnit(inline.unitText)||prior.rawText!==inline.rawText||prior.sourceKey!==`responses:${src.sourceId}:${inline.sourceLine}`||prior.sourceRef!==`message:${src.sourceId}#L${inline.sourceLine}`)return false;
 if(![Number(inline.quantityText.replace(",","")),Number(inline.quantityText.replace(",","."))].includes(prior.quantity))return false;
 const ex=JSON.parse(prior.extractedJson??"null"),proof=ex?.inlineRequestProof;
 if(ex?.engine!=="RESPONSES"||ex.sourceId!==src.sourceId||ex.sourceVersion!==src.sourceVersion||ex.sourceLine!==inline.sourceLine||ex.quantityText!==inline.quantityText||ex.unitText!==inline.unitText||!proof||proof.sourceLine!==inline.sourceLine||proof.description!==inline.description||proof.quantityText!==inline.quantityText||proof.unitText!==inline.unitText||proof.rawText!==inline.rawText||ex.office||ex.raster||ex.bodyTableProof||ex.quantityRepair)return false;
 const current=await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!current.data||current.version!==src.sourceVersion||current.data.sourceId!==src.sourceId||current.data.sourceVersion!==src.sourceVersion||current.data.triage!=="DEMAND"||current.data.body!==src.body||current.data.attachments.length)return false;
 const enquiry=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null,status:{in:["NEW","EXTRACTING","NEEDS_REVIEW","READY"]}},select:{id:true}});
 if(!enquiry||await tx.specFieldHistory.count({where:{organizationId:org,enquiryItemId:prior.id}}))return false;
 const lineIds=(await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId},select:{id:true}})).map(r=>r.id),ids=[enquiryId,src.sourceId,...lineIds],enquiryScope={organizationId:org,enquiryId},lineScope={organizationId:org,enquiryItemId:{in:lineIds}};
 const dependencies=await Promise.all([
  tx.approval.count({where:{organizationId:org,OR:[{enquiryId},{entityId:{in:ids}}]}}),tx.supplierThread.count({where:enquiryScope}),tx.sourcingMessage.count({where:enquiryScope}),tx.sourcingOfferVersion.count({where:enquiryScope}),tx.supplierQuote.count({where:{organizationId:org,OR:[{enquiryId},{enquiryItemId:{in:lineIds}}]}}),tx.supplierOffer.count({where:lineScope}),tx.buyerOffer.count({where:enquiryScope}),tx.priceComparison.count({where:enquiryScope}),tx.decisionPackage.count({where:enquiryScope}),tx.customerQuotation.count({where:enquiryScope}),tx.salesOrder.count({where:enquiryScope}),tx.stockReservation.count({where:lineScope}),tx.sourcingDemand.count({where:enquiryScope}),tx.sourcingBatchLineAllocation.count({where:enquiryScope}),tx.sourcingAllocationPlan.count({where:enquiryScope}),tx.sourcingOutreachPlan.count({where:enquiryScope}),tx.sourcingDiscoveryLine.count({where:enquiryScope}),tx.sourcingCandidateEvidence.count({where:enquiryScope}),tx.researchRun.count({where:enquiryScope}),tx.searchSession.count({where:lineScope}),tx.customerPriceReply.count({where:{organizationId:org,messageId:src.sourceId}}),tx.outboundMessage.count({where:{organizationId:org,relatedId:{in:ids}}}),tx.backgroundJob.count({where:{organizationId:org,type:{notIn:["INGEST_MESSAGE","EXTRACT_ENQUIRY","PROCUREMENT_STOCK_RECHECK"]},OR:ids.map(id=>({payloadJson:{contains:id}}))}}),
 ]);if(dependencies.some(Boolean))return false;
 const flags=[...new Set([...(Array.isArray(ex.rowReview?.flags)?ex.rowReview.flags:[]),"governor_ambiguous_order_quantity"])],reasons=[...new Set([...(Array.isArray(ex.rowReview?.reasons)?ex.rowReview.reasons:[]),ambiguousOrderQuantityReason])],missing=[...new Set([...JSON.parse(prior.missingFields),"Quantity"])];
 const repair={sourceId:src.sourceId,sourceVersion:src.sourceVersion,reason:"AMBIGUOUS_ORDER_QUANTITY",beforeQuantity:prior.quantity,afterQuantity:null,priorDigest:createHash("sha256").update(prior.extractedJson!).digest("hex"),at:new Date().toISOString()};
 const updated=await tx.enquiryItem.updateMany({where:{id:prior.id,organizationId:org,enquiryId,retiredAt:null,specSource:"EXTRACTED",specConfirmedAt:null,reviewStatus:prior.reviewStatus,updatedAt:prior.updatedAt,quantity:prior.quantity,sourceKey:prior.sourceKey,extractedJson:prior.extractedJson,approvedOfferId:null,sourcingStatus:"NOT_STARTED"},data:{quantity:null,quantityToSource:0,quantityFromStock:0,inventoryCheckedAt:null,inventoryStatus:"UNCHECKED",stockMatchStatus:null,stockIsStale:false,matchedProductId:null,matchedStockJson:null,reviewStatus:"NEEDS_REVIEW",missingFields:JSON.stringify(missing),extractedJson:JSON.stringify({...ex,quantity:null,unit:prior.unit,inlineRequestProof:inline,rowReview:{flags,reasons,unsure:true},procurementIssues:flags,quantityRepair:repair})}});
 if(updated.count!==1)return false;
 await tx.auditLog.create({data:{organizationId:org,action:"procurement.native_ambiguous_quantity_repair",entityType:"EnquiryItem",entityId:prior.id,actorLabel:"system",metaJson:JSON.stringify(repair)}});
 return true;
}
async function storeDeterministicPacketRow(tx:Tx,org:string,enquiryId:string,src:Current,doc:OfficeDemand,ordinal:number){
 const row=doc.rows[ordinal-1],item=row?.packetItem;
 if(!doc.deterministicPacket||!doc.referenceDigest||!item||!row.locator.sheet||item.quantity!==(row.quantityUnstated?null:Number(row.cells[2]))||item.unit!==procurementUnit(row.cells[3]))throw Error("PACKET_ROW_PROOF_CHANGED");
 const sourceKey=`responses:${src.sourceId}:d:${doc.id}:${ordinal}`,sourceRef=`attachment:${doc.id}#sheet=${encodeURIComponent(row.locator.sheet)}&row=${row.locator.row}`;
 const {id}=await tx.enquiryItem.create({data:{organizationId:org,enquiryId,sourceKey,lineNo:ordinal,description:item.description,rawText:row.cells.join("\t"),quantity:item.quantity,unit:item.unit,sourceRef,
  category:item.category??null,brand:item.brand??null,size:item.size??null,material:item.material??null,grade:item.grade??null,pressureRating:item.pressureRating??null,schedule:item.schedule??null,standard:item.standard??null,industrialSpecJson:item.industrialSpec?JSON.stringify(item.industrialSpec):null,fastenerSpecJson:item.fastenerSpec?JSON.stringify(item.fastenerSpec):null,missingFields:JSON.stringify(item.missingFields),confidence:JSON.stringify(item.confidence??{}),reviewStatus:item.rowReview?.unsure?"NEEDS_REVIEW":"PENDING",sourcingStatus:"NOT_STARTED",
  extractedJson:JSON.stringify({...item,engine:"RESPONSES",sourceVersion:src.sourceVersion,sourceId:src.sourceId,sourceLine:ordinal,quantityText:row.cells[2],unitText:row.cells[3],descriptionEvidence:item.description,level:"VERIFIED_OFFICE_CELLS",office:{attachmentId:doc.id,sha256:doc.sha256,format:doc.format,locator:row.locator,rowDigest:row.digest,deterministicPacket:true,referenceDigest:doc.referenceDigest}})}});
 const context=doc.packetContext;
 const date=(v:unknown)=>{const d=typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)?new Date(v+"T00:00:00Z"):v instanceof Date?v:null;return d&&Number.isFinite(d.getTime())?d:null;};
 if(context){const e=await tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null},select:{extractedJson:true,deliveryDate:true,responseDeadline:true,deliveryLocation:true,responseDeadlineEvidence:true}});
  if(e){const prior=JSON.parse(e.extractedJson??"{}");if(!prior.customerContext)await tx.enquiry.updateMany({where:{organizationId:org,id:enquiryId,extractedJson:e.extractedJson,archivedAt:null},data:{extractedJson:JSON.stringify({...prior,customerContext:context.customerContext,officePacket:{sourceId:src.sourceId,sourceVersion:src.sourceVersion,demandDigest:doc.sha256,referenceDigest:doc.referenceDigest}}),...(e.deliveryDate==null&&date(context.deliveryDate)?{deliveryDate:date(context.deliveryDate)}:{}),...(e.responseDeadline==null&&date(context.responseDeadline)?{responseDeadline:date(context.responseDeadline),responseDeadlineEvidence:JSON.stringify(context.responseDeadlineEvidence??null)}:{}),...(e.deliveryLocation==null&&context.customerContext?.deliveryLocation?{deliveryLocation:context.customerContext.deliveryLocation}:{})}});}}
 return id;
}
// Exact, single named material card corroborates the authored description and
// identifier; the order amount and UOM come ONLY from the authored body.
export async function saveNativeCardDemand(tx:Tx,org:string,enquiryId:string,src:Current,card:NativeCardProof,args:unknown):Promise<Result>{
 const p=batch.safeParse(args),unit=procurementUnit(card.unitText),quantity=Number(card.quantityText);
 if(!p.success||p.data.sourceId!==card.id||p.data.sourceVersion!==src.sourceVersion||p.data.rows.length!==1||p.data.rows[0].sourceLine!==1||p.data.rows[0].description!==card.description||p.data.rows[0].quantityText!==card.quantityText||p.data.rows[0].unitText!==card.unitText||!unit||!Number.isSafeInteger(quantity)||quantity<=0||!await verifyNativeCardWrite(tx,org,enquiryId,src,card))return reject("ORIGINAL_ROW_PROOF_INSUFFICIENT");
 const sourceKey="responses:"+src.sourceId+":card:"+card.id,sourceRef="message:"+src.sourceId+"#L"+card.descriptionSourceLine+"-L"+card.amountSourceLine;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},take:2});
 const result=(id:string):Result=>({ok:true,code:"DEMAND_ROWS_STORED",data:{accepted:[1],held:[],sourceConflicts:[]},evidenceRefs:[src.sourceId,card.id],recordIds:[id],retryable:false});
 if(rows.length){const r=rows[0],ex=JSON.parse(r.extractedJson??"{}");return rows.length===1&&r.sourceKey===sourceKey&&r.sourceRef===sourceRef&&r.description===card.description&&r.quantity===quantity&&r.unit===unit&&ex.sourceVersion===src.sourceVersion&&JSON.stringify(ex.cardDemand)===JSON.stringify(card)?result(r.id):reject("EXISTING_SOURCE_SCOPE_CONFLICT");}
 const identity=extractEvidencedLineIdentity(card.description,src.body),created=await tx.enquiryItem.create({data:{organizationId:org,enquiryId,lineNo:1,sourceKey,sourceRef,description:card.description,quantity,unit,rawText:src.body,...(identity.brand?{brand:identity.brand}:{}),...(identity.industrialSpecJson?{industrialSpecJson:identity.industrialSpecJson}:{}),extractedJson:JSON.stringify({engine:"RESPONSES",sourceId:src.sourceId,sourceVersion:src.sourceVersion,sourceLine:card.descriptionSourceLine,quantityText:card.quantityText,unitText:card.unitText,descriptionEvidence:card.description,level:"VERIFIED_AUTHORED_CARD",cardDemand:card}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"},select:{id:true}});
 return result(created.id);
}
export async function saveBodyDemand(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown,raster:RasterProof|null=null,office:OfficeDemand|null=null):Promise<Result>{
 const selectedBody=z.object({sourceId:z.string().max(180),bodyRows:z.array(z.number().int().positive()).min(1).max(20)}).strict().safeParse(args);
 if(selectedBody.success){
  if(raster||office||selectedBody.data.sourceId!==src.sourceId)return reject("BODY_TABLE_SOURCE_NOT_BOUND");
  const table=parsePlaintextDemandTable(src.body,{hasQuotedHistory:src.hasQuotedHistory,nativeBodyTableVerified:src.nativeBodyTableVerified});
  if(table.scope!=="recognized"||new Set(selectedBody.data.bodyRows).size!==selectedBody.data.bodyRows.length)return reject("BODY_TABLE_SELECTION_INVALID");
  const rows=selectedBody.data.bodyRows.map(n=>table.rows.find(r=>r.sourceLine===n));
  if(rows.some(r=>!r))return reject("BODY_TABLE_ROW_NOT_BOUND");
  args={sourceId:src.sourceId,sourceVersion:src.sourceVersion,rows:rows.map(r=>({sourceLine:r!.sourceLine,description:r!.description,quantityText:r!.quantityText,unitText:r!.unitText}))};
 }
 const selection=z.object({sourceId:z.string().max(180),worksheetRows:z.array(z.number().int().positive()).min(1).max(20)}).strict().safeParse(args);
 if(selection.success){
  if(!office||office.format!=="XLSX"||office.mixed||(src.body.trim()&&!soleBuyerWorkbookCover(src))||src.hasQuotedHistory||office.id!==selection.data.sourceId||office.version!==src.sourceVersion)return reject("WORKSHEET_SOURCE_NOT_BOUND");
  const selected=selection.data.worksheetRows;
  if(new Set(selected).size!==selected.length)return reject("DUPLICATE_SOURCE_LINE");
  const byPhysical=new Map(office.rows.map((r,i)=>[r.locator.row,{r,ordinal:i+1}]));
  if(byPhysical.size!==office.rows.length||selected.some(n=>!byPhysical.has(n)))return reject("WORKSHEET_ROW_NOT_BOUND");
  args={sourceId:office.id,sourceVersion:src.sourceVersion,rows:selected.map(n=>{const {r,ordinal}=byPhysical.get(n)!;return {sourceLine:ordinal,description:r.cells[1],quantityText:r.cells[2],unitText:r.cells[3]};})};
 }
 const p=batch.safeParse(args);if(!p.success)return reject("INVALID_ARGUMENTS");
 const image=raster?.id===p.data.sourceId&&raster.version===src.sourceVersion?raster:null;
 const doc=office?.id===p.data.sourceId&&office.version===src.sourceVersion?office:null;
 if((!doc&&!image&&p.data.sourceId!==src.sourceId)||p.data.sourceVersion!==src.sourceVersion)return reject("SOURCE_VERSION_MISMATCH");
 if(image?.declared){
  const old=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null}});
  if(old.length&&(old.length!==image.declared.count||old.some(r=>{const ex=JSON.parse(r.extractedJson??"{}");return ex.sourceVersion!==src.sourceVersion||ex.raster?.attachmentId!==image.id||ex.raster.sha256!==image.sha256||JSON.stringify(ex.raster.declared)!==JSON.stringify(image.declared)||!image.rows.some((row,i)=>r.sourceKey===`responses:${src.sourceId}:a:${image.id}:${i+1}`&&r.description===row.cells[1]&&r.quantity===Number(row.cells[2].replace(/,/g,""))&&r.unit===procurementUnit(row.cells[3]));})))return reject("EXISTING_SOURCE_SCOPE_CONFLICT");
 }
 if(image?.pair){
  const g=image.pair,selected=g.files.find(x=>x.id===image.id&&x.sha256===image.sha256);
  if(g.files.length!==2||new Set(g.files.map(f=>f.id)).size!==2||!selected||!g.files.every(f=>f.rows.length>0&&f.rows.length<=20)||g.offset!==(g.files[0].id===image.id?0:g.files[0].rows.length)||JSON.stringify(selected.rows)!==JSON.stringify(image.rows))return reject("RASTER_PAIR_INVALID");
  // Never append to an existing unproven/edited source set or bind only one
  // side of a disagreeing pair. Every existing row must still match the exact
  // locally inspected pair proof before any new row is persisted.
  const existing=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},select:{sourceKey:true,lineNo:true,description:true,quantity:true,unit:true,extractedJson:true,specSource:true,specConfirmedAt:true}});
  if(existing.some(r=>{
   const x=JSON.parse(r.extractedJson??"{}"),f=g.files.find(y=>y.id===x.raster?.attachmentId&&y.sha256===x.raster?.sha256),n=x.sourceLine,actual=f?.rows[n-1];
   return !f||!actual||x.sourceVersion!==src.sourceVersion||x.raster?.pairDigest!==g.digest||r.specSource!=="EXTRACTED"||!!r.specConfirmedAt||r.sourceKey!=="responses:"+src.sourceId+":a:"+f.id+":"+n||r.lineNo!==((g.files[0].id===f.id?0:g.files[0].rows.length)+n)||r.description!==actual.cells[1]||r.quantity!==Number(actual.cells[2].replace(/,/g,""))||r.unit!==procurementUnit(actual.cells[3]);
  }))return reject("RASTER_PAIR_EXISTING_ROWS_CONFLICT");
 }
 const seen=new Set<number>(),source=src.body.split(/\r?\n/),bodyScope=bodyScopes(src.body,src.hasQuotedHistory,src.nativeBodyTableVerified),out:string[]=[],accepted:number[]=[],held:{sourceLine:number;code:string}[]=[];
 if(new Set(p.data.rows.map(r=>r.sourceLine)).size!==p.data.rows.length)return reject("DUPLICATE_SOURCE_LINE");
 const priorBodyRows=!doc&&!image&&[...bodyScope.anchors.values()].some(x=>!!x.table)?await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{sourceKey:true,extractedJson:true}}):[];
 for(const r of p.data.rows){
  const officeRow=doc?.rows[r.sourceLine-1],cell=image?.rows[r.sourceLine-1];const original=doc?officeRow?.cells.join("\t")??null:image?(cell?.cells.join("\t")??null):source[r.sourceLine-1],q=r.quantityText,u=r.unitText,modelDescription=normalized(r.description);
  const explicitTable=!doc&&!image?bodyScope.anchors.get(r.sourceLine)?.table:undefined,explicitInline=!doc&&!image?bodyScope.anchors.get(r.sourceLine)?.inline:undefined,unit=explicitTable&&explicitTable.unitText===u?procurementTableUnit(u):procurementUnit(u);
  const unitUnstated=!!officeRow&&officeRow.cells[3]===""&&u===""||explicitTable?.unitUnresolved===true&&explicitTable.unitText===u&&!unit||explicitInline?.unitUnstated===true&&u===""&&!unit;
  const quantityUnstated=!!doc?.packetScoped&&officeRow?.quantityUnstated===true&&officeRow.cells[2]===""&&q==="";
  let d=modelDescription;
  const fail=(code:string)=>held.push({sourceLine:r.sourceLine,code});
  if(!original||seen.has(r.sourceLine)||original.length>1200){fail("INVALID_SOURCE_LINE");continue}seen.add(r.sourceLine);
  if((!quantityUnstated&&!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(q))||(!unit&&!unitUnstated)||!/[A-Za-z]/.test(d)){fail("UNSUPPORTED_QUANTITY_OR_UNIT");continue}
  const generic= !doc&&!image?bodyScope.anchors.get(r.sourceLine)?.numberedQuantity:undefined,genericAmbiguous=generic?.quantityAmbiguous===true&&generic.quantityText===q&&procurementUnit(generic.unitText)===unit;
  const numericQuantity=Number(q.replace(/,/g,""));if(!quantityUnstated&&(!Number.isFinite(numericQuantity)||numericQuantity<=0||numericQuantity>Number.MAX_SAFE_INTEGER)){fail("QUANTITY_OUT_OF_RANGE");continue}const quantity=quantityUnstated||explicitTable?.quantityAmbiguous||explicitInline?.quantityAmbiguous||genericAmbiguous?null:numericQuantity;
  const scope=!image&&!doc?bodyScope.anchors.get(r.sourceLine):undefined;
  if(!image&&!doc&&bodyScope.continuations.has(r.sourceLine)){fail("ROW_CONTINUATION_NOT_STANDALONE");continue}
  if(!image&&!doc&&!scope){fail("ROW_NOT_CURRENT_BODY_ANCHOR");continue}
  if(scope?.ambiguous){fail(bodyScope.claimed.has(r.sourceLine)?"TABLE_ROW_UNRESOLVED":"ROW_CONTINUATION_UNRESOLVED");continue}
  const table=scope?.table;
  const exactQualifiers=scope?.qualifiers??[],suffix=exactQualifiers.map(q=>q.text).join(" "),baseDescription=suffix&&d.endsWith(" "+suffix)?d.slice(0,-suffix.length-1):suffix?"":d;
  if(suffix&&!baseDescription){fail("ROW_CONTINUATION_LITERAL_NOT_BOUND");continue}
  const physical=normalized(original);const quoted=rx(baseDescription),amount=rx(q)+"\\s*"+rx(u);
  const numbered="(?:\\d{1,4}[.)](?:\\s+|(?=[\\p{L}]))|[-•]\\s+)?";
  const trailing=new RegExp("^"+numbered+quoted+"(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)"+amount+"[.;]?$","u");
  const leading=new RegExp("^"+numbered+amount+"(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)"+quoted+"[.;]?$","u");
  const inline=scope?.inline;
  const bound=doc?!!officeRow&&officeRow.cells[1]===d&&officeRow.cells[2]===q&&officeRow.cells[3]===u:cell?cell.cells[0]===String(r.sourceLine)&&cell.cells[1]===d&&cell.cells[2]===q&&cell.cells[3]===u:!image&&(inline?inline.description===d&&inline.quantityText===q&&inline.unitText===u:trailing.test(physical)||leading.test(physical));
  const tableBound=table&&table.quantityText===q&&table.unitText===u&&(table.description===d||!!table.identityFields?.length&&!!table.literalCoreAlternatives?.includes(d));
  if(table?!tableBound:!bound){fail(table?"TABLE_ROW_LITERAL_NOT_BOUND":"ROW_LITERAL_NOT_BOUND");continue}
  // Exact core-only model decision for a unique explicitly labelled vertical row: retain its complete original identity fields. No partial/fuzzy source matching.
  if(table&&tableBound)d=table.description;
  const sourceKey="responses:"+src.sourceId+":"+(doc?"d:"+doc.id+":":image?"a:"+image.id+":":"")+r.sourceLine;
  // Never replace a separately persisted read or a human confirmation merely
  // because the new table parser now recognizes a wider original row span.
  if(table&&priorBodyRows.some(old=>{const ex=JSON.parse(old.extractedJson??"{}");return old.sourceKey!==sourceKey&&!ex.office&&!ex.raster&&table.sourceLines.includes(ex.sourceLine);})){fail("EXISTING_SOURCE_SCOPE_CONFLICT");continue}
  const label=!image&&!doc?original.trim().match(/^(\d{1,4})[.)](?=\s+\S|[\p{L}])/u):null;
  const bodyMax=doc?.mixed?bodyPositions(src.body,src.hasQuotedHistory,src.nativeBodyTableVerified).reduce((n,i)=>{const x=/^(\d{1,4})[.)](?=\s+\S|[\p{L}])/u.exec(source[i-1].trim());return Math.max(n,x&&Number(x[1])>0?Number(x[1]):i);},0):0;
  const lineNo=image?.pair?image.pair.offset+r.sourceLine:doc?.mixed?bodyMax+r.sourceLine:label&&Number(label[1])>0?Number(label[1]):r.sourceLine;
  const prior=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,sourceKey}});
  if(prior){if(!doc&&!image&&inline?.quantityAmbiguous&&prior.quantity!==null&&await repairInlineAmount(tx,org,enquiryId,src,prior,inline)){out.push(prior.id);accepted.push(r.sourceLine);continue} if(prior.retiredAt||doc?.packetScoped&&JSON.parse(prior.extractedJson??"{}").office?.rowDigest!==officeRow?.digest||prior.description!==(officeRow?.packetItem?.description??d)||(doc?.format==="XLSX"&&officeRow?!(JSON.parse(prior.extractedJson??"{}").quantityText===q&&JSON.parse(prior.extractedJson??"{}").office?.rowDigest===officeRow.digest&&JSON.parse(prior.extractedJson??"{}").office?.sha256===doc.sha256&&JSON.parse(prior.extractedJson??"{}").office?.attachmentId===doc.id&&await storedWorkbookQuantityMatches(tx,org,enquiryId,prior.id,quantity)):prior.quantity!==quantity)||prior.unit!==unit||JSON.parse(prior.extractedJson??"{}").sourceVersion!==src.sourceVersion||(!doc&&!image&&!validStoredBodyProof(scope,JSON.parse(prior.extractedJson??"{}").bodyContinuationLines,JSON.parse(prior.extractedJson??"{}").bodyTableProof,JSON.parse(prior.extractedJson??"{}").inlineRequestProof))){fail("ROW_VERSION_CONFLICT");continue}out.push(prior.id);accepted.push(r.sourceLine);continue}
  if(doc?.deterministicPacket&&officeRow?.packetItem){const id=await storeDeterministicPacketRow(tx,org,enquiryId,src,doc,r.sourceLine);out.push(id);accepted.push(r.sourceLine);continue;}
  const rawLine=table?table.rawText:exactQualifiers.length?[original,...exactQualifiers.map(q=>source[q.sourceLine-1])].join("\n"):original;const identity=extractEvidencedLineIdentity(d,rawLine);const conflicts=[...(quantityUnstated?[{field:"quantity",reason:"Ordered quantity is blank in the original requested sheet. No quantity was inferred."}]:[]),...(table?.technicalConflicts??[]),...((table?.quantityAmbiguous||inline?.quantityAmbiguous||genericAmbiguous)?[{field:"quantity",reason:"The written comma-separated quantity may mean a decimal or thousands separator. No ordered quantity was selected."}]:[])];const rowReview=conflicts.length?{flags:conflicts.map(c=>c.field==="quantity"&&(inline?.quantityAmbiguous||genericAmbiguous)?"governor_ambiguous_order_quantity":"technical_conflict:"+c.field),reasons:conflicts.map(c=>c.reason),unsure:true}:undefined;const created=await tx.enquiryItem.create({data:{organizationId:org,enquiryId,sourceKey,lineNo,description:d,rawText:rawLine,quantity,unit,...((unitUnstated||conflicts.length)?{missingFields:JSON.stringify([...(unitUnstated?["Unit"]:[]),...conflicts.map(c=>c.field==="quantity"&&(inline?.quantityAmbiguous||genericAmbiguous)?"Quantity":c.field)])}:{}),...(identity.brand?{brand:identity.brand}:{}),...(identity.industrialSpecJson?{industrialSpecJson:identity.industrialSpecJson}:{}),...(inline&&!doc&&!image?inlineLiteralTechnicalFields(inline):{}),...(doc?.format==="XLSX"&&officeRow?.technical?officeRow.technical:{}),sourceRef:doc&&officeRow?"attachment:"+doc.id+"#row="+officeRow.locator.row:image?"attachment:"+image.id+"#row="+r.sourceLine:"message:"+src.sourceId+"#L"+r.sourceLine+(table&&table.sourceLines.length>1&&table.sourceLines.every((n,i)=>n===table.sourceLine+i)?"-L"+table.sourceLines.at(-1):exactQualifiers.length?"-L"+exactQualifiers.at(-1)!.sourceLine:""),extractedJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,sourceId:src.sourceId,sourceLine:r.sourceLine,quantityText:q,unitText:u,descriptionEvidence:d,...(table&&modelDescription!==d?{modelDescriptionEvidence:modelDescription}:{}),level:doc?"VERIFIED_OFFICE_CELLS":image?"VERIFIED_IMAGE_CELLS":table?"VERIFIED_PLAINTEXT_TABLE_ROW":exactQualifiers.length?"CURRENT_LINE_WITH_DIRECT_QUALIFIERS":"CURRENT_LINE_LITERAL",...(inline&&!doc&&!image?{inlineRequestProof:inline,...(inline.quantityAmbiguous?{quantity:null,unit}: {})}:{}),...(genericAmbiguous?{numberedQuantityProof:generic,quantity:null,unit}:{}),...(table?{bodyTableProof:table,...(table.orderDescription?{sourceEvidence:{originalDescription:table.orderDescription},otherSpecs:table.originalColumns?{source_additional_details:table.originalColumns[3]?.text??""}:{source_external_note:table.technicalNote}}:{})}:{}),...(rowReview?{rowReview,procurementIssues:rowReview.flags}:{}),...(exactQualifiers.length?{bodyContinuationLines:exactQualifiers}:{}),...(doc&&officeRow?{office:{attachmentId:doc.id,sha256:doc.sha256,format:doc.format,locator:officeRow.locator,rowDigest:officeRow.digest,...(typeof officeRow.sourceQuantityText==="string"?{sourceQuantityText:officeRow.sourceQuantityText}:{})}}:{}),...(image&&cell?{raster:{attachmentId:image.id,sha256:image.sha256,role:"BUYER_RFQ_DEMAND_TABLE",cellBounds:cell.bounds,...(image.declared?{declared:image.declared}:{}),...(image.pair?{pairDigest:image.pair.digest,pairFiles:image.pair.files.map(f=>({attachmentId:f.id,sha256:f.sha256,rowCount:f.rows.length}))}:{}),...(image.frame===1?{frame:image.frame,width:image.width,height:image.height,orientation:image.orientation}:{})}}:{})}),reviewStatus:rowReview?"NEEDS_REVIEW":"PENDING",sourcingStatus:"NOT_STARTED"},select:{id:true}});
  if(doc?.format==="XLSX"&&officeRow&&quantity!==null)await bindNewWorkbookQuantity(tx,org,enquiryId,created.id,q);
  out.push(created.id);accepted.push(r.sourceLine);
 }
 return {ok:out.length>0,code:held.length?"SOURCE_ROWS_PARTIALLY_BOUND":"DEMAND_ROWS_STORED",data:{accepted,held,sourceConflicts:accepted.flatMap(n=>{const t=bodyScope.anchors.get(n)?.table,c=[...(doc?.packetScoped&&doc.rows[n-1]?.quantityUnstated?[{field:"quantity"}]:[]),...(t?.technicalConflicts??[]),...((t?.quantityAmbiguous||bodyScope.anchors.get(n)?.inline?.quantityAmbiguous||bodyScope.anchors.get(n)?.numberedQuantity?.quantityAmbiguous)?[{field:"quantity"}]:[])];return c.length?[{sourceLine:n,fields:c.map(x=>x.field)}]:[]})},evidenceRefs:[src.sourceId],recordIds:out,retryable:false};
}
export async function readStock(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown):Promise<Result>{
 const p=ids.safeParse(args);if(!p.success)return reject("INVALID_LINE_IDS");
 // This signal certifies only the shape of the tool argument. It is not product evidence or permission to retry.
 if(p.data.lineIds.length===2&&p.data.lineIds[0]===p.data.lineIds[1])return reject("INVALID_DUPLICATE_INVENTORY_LINE_ID");
 if(new Set(p.data.lineIds).size!==p.data.lineIds.length)return reject("INVALID_LINE_IDS");
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:p.data.lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},orderBy:{lineNo:"asc"}});
 if(rows.length!==p.data.lineIds.length||rows.some(r=>JSON.parse(r.extractedJson??"{}").sourceVersion!==src.sourceVersion))return reject("LINE_SCOPE_OR_VERSION_MISMATCH");
 const scope=bodyScopes(src.body,src.hasQuotedHistory,src.nativeBodyTableVerified);
 if(rows.some(r=>{const e=JSON.parse(r.extractedJson??"{}");return !e.office&&!e.raster&&(scope.claimed.has(e.sourceLine)||!!e.bodyTableProof||!!scope.anchors.get(e.sourceLine)?.inline||!!e.inlineRequestProof||!!scope.anchors.get(e.sourceLine)?.numberedQuantity?.quantityAmbiguous)&&(!scope.anchors.has(e.sourceLine)||!validStoredBodyProof(scope.anchors.get(e.sourceLine),e.bodyContinuationLines,e.bodyTableProof,e.inlineRequestProof)||!matchesTableValues(scope.anchors.get(e.sourceLine),r));}))return reject("TABLE_ROW_PROOF_REQUIRED");

 if(rows.some(r=>JSON.parse(r.extractedJson??"{}").office?.deterministicPacket)){
  const current=await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
  const proof=current.data&&current.version===src.sourceVersion?await (await import("./deterministicOfficePacket")).resolveDeterministicOfficePacket(org,enquiryId,current.data,tx):null;
  if(!proof)return reject("PACKET_ORIGINAL_UNAVAILABLE");
  if(rows.some(r=>{const e=JSON.parse(r.extractedJson??"{}"),p=proof.office.rows[e.sourceLine-1];return !p||!e.office?.deterministicPacket||e.office.rowDigest!==p.digest||e.office.referenceDigest!==proof.office.referenceDigest||r.description!==p.packetItem?.description||r.quantity!==p.packetItem?.quantity||r.unit!==p.packetItem?.unit||r.specConfirmedAt||r.specSource!=="EXTRACTED";}))return reject("PACKET_ROW_PROOF_REQUIRED");
 }
 await (await import("./signedOfferAuthority")).preserveLegacyOrdinaryIssueStockProof(tx,org,enquiryId,rows.map(r=>r.id));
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
  const source=JSON.parse(r.extractedJson??"{}"),t=scope.anchors.get(source.sourceLine)?.table,conflicts=[...(t?.technicalConflicts??[]),...((t?.quantityAmbiguous||scope.anchors.get(source.sourceLine)?.inline?.quantityAmbiguous||scope.anchors.get(source.sourceLine)?.numberedQuantity?.quantityAmbiguous)?[{field:"quantity"}]:[])];
  if(r.quantity===null||r.unit===null||!source.office&&!source.raster&&conflicts.length||source.office?.deterministicPacket&&source.rowReview?.flags?.length){
   const evidence={id:r.id,status:"UNKNOWN",fromStock:null,toSource:null,productId:null,match:null,reason:r.quantity===null?"Ordered quantity is unresolved. No stock allocation or shortage was asserted.":r.unit===null?"The order unit is not established. No stock allocation or shortage was asserted.":"Conflicting or incomplete source specification. No stock was asserted.",checkedAt:new Date().toISOString(),basis:"UNKNOWN"};
   await tx.enquiryItem.updateMany({where:{id:r.id,enquiryId,organizationId:org,retiredAt:null},data:{inventoryStatus:"UNCHECKED",inventoryCheckedAt:new Date(evidence.checkedAt),stockIsStale:false,stockMatchStatus:null,matchedProductId:null,quantityFromStock:0,quantityToSource:0,matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,coverage:evidence})}});
   lines.push(evidence);continue;
  }
  if(organization?.inventoryMode==="SOURCING_FIRST"){
   // Explicit sourcing-first is a demand policy, not physical inventory
   // evidence. Never run/credit a physical match or infer a warehouse count.
   // The current native source approval is still required by every RFQ tool.
   const demand=src.repairResearchOnly?null:sourceFirstDemand(r,{org,enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,inventoryMode:organization.inventoryMode});
   const evidence={id:r.id,status:"UNKNOWN",fromStock:null,toSource:null,productId:null,match:null,reason:demand?"Company uses sourcing-first. Request the full source-bound demand; physical stock and shortage remain unknown.":"Company uses sourcing-first, but the current order line is unresolved. No stock or sourcing quantity was asserted.",checkedAt:new Date().toISOString(),basis:demand?SOURCE_FIRST_BASIS:"UNKNOWN",...(demand?{requiredSourcingQty:demand.quantity,sourceDemandDigest:demand.demandDigest}:{})};
   await tx.enquiryItem.updateMany({where:{id:r.id,enquiryId,organizationId:org,retiredAt:null},data:{inventoryStatus:"UNCHECKED",inventoryCheckedAt:new Date(evidence.checkedAt),stockIsStale:false,stockMatchStatus:null,matchedProductId:null,quantityFromStock:0,quantityToSource:0,matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,coverage:evidence})}});
   lines.push(evidence);continue;
  }
  const o=await checkInventoryForItem(r.id);
  const known=!!procurementUnit(r.unit)&&!o.stale&&!!o.matchedProductId&&["EXACT","EQUIVALENT"].includes(o.matchStatus??"")&&["AVAILABLE","PARTIAL","NONE"].includes(o.status);
  const status=known?(o.status==="AVAILABLE"?"CONFIRMED_COVERED":o.status==="PARTIAL"?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT"):"UNKNOWN";
  let evidence={id:r.id,status,fromStock:known?o.fromStock:null,toSource:known?o.toSource:null,productId:o.matchedProductId,match:o.matchStatus as string|null,reason:o.note,checkedAt:new Date().toISOString(),basis:known?"PHYSICAL_MATCH":"UNKNOWN"};
  const brief=briefs.find(b=>b.lineId===r.id);
  if(!known&&procurementUnit(r.unit)&&policy&&brief&&addr){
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
