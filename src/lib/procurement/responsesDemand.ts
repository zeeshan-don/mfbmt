import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { procurementUnit, procurementTableUnit } from "../catalog/procurementUnits";
import type {OfficeDemand} from "./responsesDemandOffice";
import type { RasterProof } from "./responsesRaster";
import {resolveOptionInventory} from "../unattended/optionInventory";
import {parseEmailAddress} from "../intake/identity";
import { checkInventoryForItem } from "../inventory/check";
import {parsePlaintextDemandTable} from "./responsesPlaintextTable";
import { buildIndustrialSpec } from "../catalog/industrialSpec";

type Tx=Prisma.TransactionClient;
type Current={sourceId:string;sourceVersion:string;body:string;hasQuotedHistory?:boolean};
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
type BodyContinuation={sourceLine:number;text:string};
type TableProof=ReturnType<typeof parsePlaintextDemandTable>["rows"][number];
type BodyRowScope={qualifiers:BodyContinuation[];ambiguous:boolean;table?:TableProof};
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
function bodyScopes(body:string,hasQuotedHistory=false){
 const lines=body.split(/\r?\n/),anchors=new Map<number,BodyRowScope>(),continuations=new Set<number>(),continuationOwner=new Map<number,number>();
 const table=parsePlaintextDemandTable(body,{hasQuotedHistory}),claimed=new Set(table.claimedLines);
 for(const row of table.rows)anchors.set(row.sourceLine,{qualifiers:[],ambiguous:row.description.length>600,table:row});
 for(const line of table.unresolved)anchors.set(line,{qualifiers:[],ambiguous:true});
 for(const entry of table.ownerByLine)if(entry.sourceLine!==entry.owner){continuations.add(entry.sourceLine);continuationOwner.set(entry.sourceLine,entry.owner);}
 // Claimed table headers, cells and continuation lines never fall back to the single-line binder.

 for(let i=0;i<lines.length;i++){
  const text=lines[i].trim();if(claimed.has(i+1)||continuations.has(i+1)||bodyBoundary.test(text))continue;
  // An explicitly labelled qualifier without a current order-line anchor is unresolved evidence, not its own item.
  const candidate=bodyCandidate(lines[i]);
  if(bodyQualifier.test(text)&&(!candidate||/^(?:note\s*:\s*)?(?:includes?|including|contains?|comprises?|comprising|consists?\s+of|consisting\s+of|with|complete\s+with|notes?)\b/i.test(text))){anchors.set(i+1,{qualifiers:[],ambiguous:true});continue;}
  if(!candidate)continue;
  const scope:BodyRowScope={qualifiers:[],ambiguous:false};
  for(let j=i+1;j<lines.length;j++){
   const q=lines[j].trim();if(claimed.has(j+1)||!q||/^\d{1,4}[.)]\s*[\p{L}]/u.test(q)||!bodyQualifier.test(q)||bodyBoundary.test(q))break;
   continuations.add(j+1);continuationOwner.set(j+1,i+1);
   if(scope.qualifiers.length>=8||q.length>600||qualifierAmbiguous(q)){scope.ambiguous=true;break;}
   scope.qualifiers.push({sourceLine:j+1,text:normalized(q)});
  }
  anchors.set(i+1,scope);
 }
 return {anchors:new Map([...anchors].sort(([a],[b])=>a-b)),continuations,continuationOwner,claimed};
}
function bodyPositions(body:string,hasQuotedHistory=false){return [...bodyScopes(body,hasQuotedHistory).anchors.keys()];}
function validTableProof(scope:TableProof,proof:unknown){
 if(!proof||typeof proof!=="object")return false;
 const p=proof as Partial<TableProof>;
 return p.sourceLine===scope.sourceLine&&p.headerLine===scope.headerLine&&p.unitSpan?.sourceLine===scope.unitSpan.sourceLine&&p.unitSpan.from===scope.unitSpan.from&&p.unitSpan.to===scope.unitSpan.to&&p.quantitySpan?.sourceLine===scope.quantitySpan.sourceLine&&p.quantitySpan.from===scope.quantitySpan.from&&p.quantitySpan.to===scope.quantitySpan.to&&p.description===scope.description&&p.quantityText===scope.quantityText&&p.unitText===scope.unitText&&p.rawText===scope.rawText&&Array.isArray(p.sourceLines)&&p.sourceLines.length===scope.sourceLines.length&&scope.sourceLines.every((n,i)=>p.sourceLines![i]===n);
}
function matchesTableValues(scope:BodyRowScope|undefined,row:{description:string;quantity:number|null;unit:string|null}){
 const table=scope?.table;
 return !table||(row.description===table.description&&row.quantity===Number(table.quantityText.replace(/,/g,""))&&row.unit===procurementTableUnit(table.unitText));
}
function validStoredBodyProof(scope:BodyRowScope|undefined,proof:unknown,tableProof?:unknown){
 if(!scope)return !tableProof;
 if(scope.ambiguous)return false;
 if(scope.table)return validTableProof(scope.table,tableProof);
 if(tableProof)return false;
 if(!scope.qualifiers.length)return !Array.isArray(proof)||proof.length===0;
 return Array.isArray(proof)&&proof.length===scope.qualifiers.length&&scope.qualifiers.every((q,i)=>proof[i]?.sourceLine===q.sourceLine&&proof[i]?.text===q.text);
}
export async function sourceWorklist(tx:Tx,org:string,enquiryId:string,src:Current,raster:RasterProof|null,office:OfficeDemand|null=null){
 const bodyScope=bodyScopes(src.body,src.hasQuotedHistory),body=[...bodyScope.anchors.keys()],indices=office?office.rows.map((_,i)=>i+1):raster?raster.rows.map((_,i)=>i+1):body;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true,description:true,quantity:true,unit:true,extractedJson:true,inventoryCheckedAt:true,matchedStockJson:true},orderBy:[{lineNo:"asc"},{id:"asc"}]});
 const assigned=new Set<number>(),bodyAssigned=new Set<number>(),legacyContinuationOwners=new Set<number>(),unchecked:string[]=[];let current=0,unknownStockCount=0;
 for(const row of rows){const e=JSON.parse(row.extractedJson??"{}");if(e.sourceVersion!==src.sourceVersion)continue;current++;
  const legacyOwner=!e.office&&!e.raster?bodyScope.continuationOwner.get(e.sourceLine):undefined;if(legacyOwner)legacyContinuationOwners.add(legacyOwner);
  const claimed=bodyScope.claimed.has(e.sourceLine);
  const bodyProof=!legacyOwner&&!e.office&&!e.raster&&(!claimed||bodyScope.anchors.has(e.sourceLine))&&validStoredBodyProof(bodyScope.anchors.get(e.sourceLine),e.bodyContinuationLines,e.bodyTableProof)&&matchesTableValues(bodyScope.anchors.get(e.sourceLine),row);
  if(bodyProof)bodyAssigned.add(e.sourceLine);
  if(office?e.office?.attachmentId===office.id:raster?e.raster?.attachmentId===raster.id:bodyProof)assigned.add(e.sourceLine);
  if(claimed&&!e.office&&!e.raster&&!bodyProof)continue;
  if(!row.inventoryCheckedAt)unchecked.push(row.id);else{const stock=JSON.parse(row.matchedStockJson??"{}");if(stock.sourceVersion===src.sourceVersion&&stock.coverage?.status==="UNKNOWN")unknownStockCount++;}}
 for(const owner of legacyContinuationOwners){bodyAssigned.delete(owner);if(!office&&!raster)assigned.delete(owner);}
 const pending=indices.filter(i=>!assigned.has(i)),bodyPending=office?.mixed?body.filter(i=>!bodyAssigned.has(i)):[];const groups=[...(bodyPending.length?[{sourceId:src.sourceId,lines:bodyPending.slice(0,20)}]:[]),...(pending.length?[{sourceId:office?.id??raster?.id??src.sourceId,lines:pending.slice(0,20)}]:[])];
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
export async function saveBodyDemand(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown,raster:RasterProof|null=null,office:OfficeDemand|null=null):Promise<Result>{
 const p=batch.safeParse(args);if(!p.success)return reject("INVALID_ARGUMENTS");
 const image=raster?.id===p.data.sourceId&&raster.version===src.sourceVersion?raster:null;
 const doc=office?.id===p.data.sourceId&&office.version===src.sourceVersion?office:null;
 if((!doc&&!image&&p.data.sourceId!==src.sourceId)||p.data.sourceVersion!==src.sourceVersion)return reject("SOURCE_VERSION_MISMATCH");
 const seen=new Set<number>(),source=src.body.split(/\r?\n/),bodyScope=bodyScopes(src.body,src.hasQuotedHistory),out:string[]=[],accepted:number[]=[],held:{sourceLine:number;code:string}[]=[];
 if(new Set(p.data.rows.map(r=>r.sourceLine)).size!==p.data.rows.length)return reject("DUPLICATE_SOURCE_LINE");
 for(const r of p.data.rows){
  const officeRow=doc?.rows[r.sourceLine-1],cell=image?.rows[r.sourceLine-1];const original=doc?officeRow?.cells.join("\t")??null:image?(cell?.cells.join("\t")??null):source[r.sourceLine-1],q=r.quantityText,u=r.unitText,modelDescription=normalized(r.description);
  const explicitTable=!doc&&!image?bodyScope.anchors.get(r.sourceLine)?.table:undefined,unit=explicitTable&&explicitTable.unitText===u?procurementTableUnit(u):procurementUnit(u);
  let d=modelDescription;
  const fail=(code:string)=>held.push({sourceLine:r.sourceLine,code});
  if(!original||seen.has(r.sourceLine)||original.length>1200){fail("INVALID_SOURCE_LINE");continue}seen.add(r.sourceLine);
  if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(q)||!unit||!/[A-Za-z]/.test(d)){fail("UNSUPPORTED_QUANTITY_OR_UNIT");continue}
  const quantity=Number(q.replace(/,/g,""));if(!Number.isFinite(quantity)||quantity<=0||quantity>Number.MAX_SAFE_INTEGER){fail("QUANTITY_OUT_OF_RANGE");continue}
  const scope=!image&&!doc?bodyScope.anchors.get(r.sourceLine):undefined;
  if(!image&&!doc&&bodyScope.continuations.has(r.sourceLine)){fail("ROW_CONTINUATION_NOT_STANDALONE");continue}
  if(!image&&!doc&&!scope){fail("ROW_NOT_CURRENT_BODY_ANCHOR");continue}
  if(scope?.ambiguous){fail(bodyScope.claimed.has(r.sourceLine)?"TABLE_ROW_UNRESOLVED":"ROW_CONTINUATION_UNRESOLVED");continue}
  const table=scope?.table;
  const exactQualifiers=scope?.qualifiers??[],suffix=exactQualifiers.map(q=>q.text).join(" "),baseDescription=suffix&&d.endsWith(" "+suffix)?d.slice(0,-suffix.length-1):suffix?"":d;
  if(suffix&&!baseDescription){fail("ROW_CONTINUATION_LITERAL_NOT_BOUND");continue}
  const physical=normalized(original);const quoted=rx(baseDescription),amount=rx(q)+"\\s*"+rx(u);
  const numbered="(?:\\d{1,4}[.)]\\s*(?=[^0-9])|[-•]\\s+)?";
  const trailing=new RegExp("^"+numbered+quoted+"(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)"+amount+"[.;]?$","u");
  const leading=new RegExp("^"+numbered+amount+"(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)"+quoted+"[.;]?$","u");
  const bound=doc?!!officeRow&&officeRow.cells[1]===d&&officeRow.cells[2]===q&&officeRow.cells[3]===u:cell?cell.cells[0]===String(r.sourceLine)&&cell.cells[1]===d&&cell.cells[2]===q&&cell.cells[3]===u:!image&&(trailing.test(physical)||leading.test(physical));
  const tableBound=table&&table.quantityText===q&&table.unitText===u&&(table.description===d||!!table.identityFields?.length&&!!table.literalCoreAlternatives?.includes(d));
  if(table?!tableBound:!bound){fail(table?"TABLE_ROW_LITERAL_NOT_BOUND":"ROW_LITERAL_NOT_BOUND");continue}
  // Exact core-only model decision for a unique explicitly labelled vertical row: retain its complete original identity fields. No partial/fuzzy source matching.
  if(table&&tableBound)d=table.description;
  const sourceKey="responses:"+src.sourceId+":"+(doc?"d:"+doc.id+":":image?"a:"+image.id+":":"")+r.sourceLine;
  const label=!image&&!doc?original.trim().match(/^(\d{1,4})[.)](?=\s*[A-Za-z])/):null;
  const bodyMax=doc?.mixed?bodyPositions(src.body,src.hasQuotedHistory).reduce((n,i)=>{const x=/^(\d{1,4})[.)]\s*(?=[A-Za-z])/.exec(source[i-1].trim());return Math.max(n,x&&Number(x[1])>0?Number(x[1]):i);},0):0;
  const lineNo=doc?.mixed?bodyMax+r.sourceLine:label&&Number(label[1])>0?Number(label[1]):r.sourceLine;
  const prior=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,sourceKey},select:{id:true,description:true,quantity:true,unit:true,extractedJson:true}});
  if(prior){if(prior.description!==d||prior.quantity!==quantity||prior.unit!==unit||JSON.parse(prior.extractedJson??"{}").sourceVersion!==src.sourceVersion||(!doc&&!image&&!validStoredBodyProof(scope,JSON.parse(prior.extractedJson??"{}").bodyContinuationLines,JSON.parse(prior.extractedJson??"{}").bodyTableProof))){fail("ROW_VERSION_CONFLICT");continue}out.push(prior.id);accepted.push(r.sourceLine);continue}
  const rawLine=table?table.rawText:exactQualifiers.length?[original,...exactQualifiers.map(q=>source[q.sourceLine-1])].join("\n"):original;const identity=extractEvidencedLineIdentity(d,rawLine);const created=await tx.enquiryItem.create({data:{organizationId:org,enquiryId,sourceKey,lineNo,description:d,rawText:rawLine,quantity,unit,...(identity.brand?{brand:identity.brand}:{}),...(identity.industrialSpecJson?{industrialSpecJson:identity.industrialSpecJson}:{}),sourceRef:doc&&officeRow?"attachment:"+doc.id+"#row="+officeRow.locator.row:image?"attachment:"+image.id+"#row="+r.sourceLine:"message:"+src.sourceId+"#L"+r.sourceLine+(table&&table.sourceLines.length>1&&table.sourceLines.every((n,i)=>n===table.sourceLine+i)?"-L"+table.sourceLines.at(-1):exactQualifiers.length?"-L"+exactQualifiers.at(-1)!.sourceLine:""),extractedJson:JSON.stringify({engine:"RESPONSES",sourceVersion:src.sourceVersion,sourceId:src.sourceId,sourceLine:r.sourceLine,quantityText:q,unitText:u,descriptionEvidence:d,...(table&&modelDescription!==d?{modelDescriptionEvidence:modelDescription}:{}),level:doc?"VERIFIED_OFFICE_CELLS":image?"VERIFIED_IMAGE_CELLS":table?"VERIFIED_PLAINTEXT_TABLE_ROW":exactQualifiers.length?"CURRENT_LINE_WITH_DIRECT_QUALIFIERS":"CURRENT_LINE_LITERAL",...(table?{bodyTableProof:table}:{}),...(exactQualifiers.length?{bodyContinuationLines:exactQualifiers}:{}),...(doc&&officeRow?{office:{attachmentId:doc.id,sha256:doc.sha256,format:doc.format,locator:officeRow.locator,rowDigest:officeRow.digest}}:{}),...(image&&cell?{raster:{attachmentId:image.id,sha256:image.sha256,role:"BUYER_RFQ_DEMAND_TABLE",cellBounds:cell.bounds,...(image.frame===1?{frame:image.frame,width:image.width,height:image.height,orientation:image.orientation}:{})}}:{})}),reviewStatus:"PENDING",sourcingStatus:"NOT_STARTED"},select:{id:true}});
  out.push(created.id);accepted.push(r.sourceLine);
 }
 return {ok:out.length>0,code:held.length?"SOURCE_ROWS_PARTIALLY_BOUND":"DEMAND_ROWS_STORED",data:{accepted,held},evidenceRefs:[src.sourceId],recordIds:out,retryable:false};
}
export async function readStock(tx:Tx,org:string,enquiryId:string,src:Current,args:unknown):Promise<Result>{
 const p=ids.safeParse(args);if(!p.success)return reject("INVALID_LINE_IDS");
 // This signal certifies only the shape of the tool argument. It is not product evidence or permission to retry.
 if(p.data.lineIds.length===2&&p.data.lineIds[0]===p.data.lineIds[1])return reject("INVALID_DUPLICATE_INVENTORY_LINE_ID");
 if(new Set(p.data.lineIds).size!==p.data.lineIds.length)return reject("INVALID_LINE_IDS");
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:p.data.lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},orderBy:{lineNo:"asc"}});
 if(rows.length!==p.data.lineIds.length||rows.some(r=>JSON.parse(r.extractedJson??"{}").sourceVersion!==src.sourceVersion))return reject("LINE_SCOPE_OR_VERSION_MISMATCH");
 const scope=bodyScopes(src.body,src.hasQuotedHistory);
 if(rows.some(r=>{const e=JSON.parse(r.extractedJson??"{}");return !e.office&&!e.raster&&(scope.claimed.has(e.sourceLine)||!!e.bodyTableProof)&&(!scope.anchors.has(e.sourceLine)||!validStoredBodyProof(scope.anchors.get(e.sourceLine),e.bodyContinuationLines,e.bodyTableProof)||!matchesTableValues(scope.anchors.get(e.sourceLine),r));}))return reject("TABLE_ROW_PROOF_REQUIRED");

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
