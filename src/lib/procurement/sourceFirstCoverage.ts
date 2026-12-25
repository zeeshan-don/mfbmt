import {createHash} from "node:crypto";
import type {EnquiryItem,Prisma} from "@prisma/client";
import {procurementUnit,procurementTableUnit} from "../catalog/procurementUnits";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {parseJson} from "../json";
import {negativeDemandIdentity} from "./preliminarySupplierResearch";
import {ordinaryQuantityMatches} from "./ordinaryQuantity";

/** This is an explicitly configured policy to request the full source-bound
 * demand, NOT a stock observation, confirmed shortage or stock reservation. */
export const SOURCE_FIRST_BASIS="SOURCING_FIRST_POLICY";
type Line=Pick<EnquiryItem,"id"|"organizationId"|"enquiryId"|"sourceKey"|"sourceRef"|"rawText"|"description"|"quantity"|"unit"|"lineNo"|"specSource"|"specConfirmedAt"|"reviewStatus"|"retiredAt"|"missingFields"|"extractedJson"|"category"|"fastenerSpecJson"|"industrialSpecJson"|"brand"|"size"|"material"|"grade"|"pressureRating"|"schedule"|"standard"|"fastenerType"|"diameter"|"threadSeries"|"pitchMm"|"lengthMm"|"propertyClass"|"finish"|"inventoryStatus"|"inventoryCheckedAt"|"stockIsStale"|"stockMatchStatus"|"matchedProductId"|"quantityFromStock"|"matchedStockJson">;
type Scope={org:string;enquiryId:string;sourceId:string;sourceVersion:string;inventoryMode:string|null|undefined};
type Extraction={engine?:string;sourceId?:string;sourceVersion?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string;level?:string;office?:unknown;raster?:unknown;cardDemand?:unknown;rowReview?:{flags?:unknown[]};procurementIssues?:unknown[]};
type Coverage={engine?:string;sourceVersion?:string;coverage?:{id?:string;status?:string;basis?:string;fromStock?:number|null;toSource?:number|null;productId?:string|null;match?:string|null;checkedAt?:string;requiredSourcingQty?:number;sourceDemandDigest?:string}};

/** Firm procurement quantity is source-authored, exact and supported for the
 * stated unit. The original text remains available for nonbinding clarification. */
export function sourceExactCommercialQuantity(row:Pick<EnquiryItem,"quantity"|"unit"|"extractedJson">){
 const witness=parseJson<Extraction>(row.extractedJson,{}).quantityText;
 if(typeof row.quantity!=="number"||!row.unit||typeof witness!=="string"||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(witness))return false;
 return ordinaryQuantityMatches(witness.replace(/,/g,""),row.quantity,row.unit);
}
/** The current source row must already have been bound independently by the
 * native demand adapter. Preserve that exact identity; reject unresolved source
 * contradictions, ambiguous quantities, invented units, and manual overrides. */
export function sourceFirstDemand(row:Line,s:Scope){
 if(s.inventoryMode!=="SOURCING_FIRST"||row.organizationId!==s.org||row.enquiryId!==s.enquiryId||row.retiredAt||row.reviewStatus!=="PENDING"||row.specSource!=="EXTRACTED"||row.specConfirmedAt||!row.sourceKey?.startsWith("responses:"+s.sourceId+":")||!row.sourceRef||!row.rawText||row.description.length>320||negativeDemandIdentity(row.description)||/@|https?:|www\.|\b(?:ignore|password|recipient|email address|phone number|instruction|company confidential)\b/i.test(row.description))return null;
 const ex=parseJson<Extraction>(row.extractedJson,{}),unit=procurementUnit(row.unit);
 if(ex.engine!=="RESPONSES"||ex.sourceId!==s.sourceId||ex.sourceVersion!==s.sourceVersion||ex.descriptionEvidence!==row.description||typeof ex.quantityText!=="string"||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(ex.quantityText)||typeof ex.unitText!=="string"||!unit||(ex.level==="VERIFIED_PLAINTEXT_TABLE_ROW"?procurementTableUnit(ex.unitText):procurementUnit(ex.unitText))!==unit||ex.rowReview?.flags?.length||ex.procurementIssues?.length||!procurementReadiness(row).canRequest)return null;
 const quantity=Number(ex.quantityText.replace(/,/g,""));
 if(!Number.isFinite(quantity)||quantity<=0||quantity>Number.MAX_SAFE_INTEGER||row.quantity!==quantity||!sourceExactCommercialQuantity(row))return null;
 const demandDigest=createHash("sha256").update(JSON.stringify([s.org,s.enquiryId,s.sourceId,s.sourceVersion,row.id,row.sourceKey,row.sourceRef,row.rawText,row.lineNo,row.description,quantity,unit,row.extractedJson,row.specSource,row.reviewStatus,row.missingFields,row.category,row.brand,row.fastenerSpecJson,row.industrialSpecJson,row.size,row.material,row.grade,row.pressureRating,row.schedule,row.standard,row.fastenerType,row.diameter,row.threadSeries,row.pitchMm,row.lengthMm,row.propertyClass,row.finish])).digest("hex");
 return {quantity,unit,demandDigest};
}

/** Callers must obtain current native case source and current organization
 * configuration, never use model assertions or a stale plan for this scope. */
export function sourceFirstSourcingIntent(row:Line,s:Scope,now=Date.now(),freshnessMs:number|null=900000){
 const d=sourceFirstDemand(row,s),v=parseJson<Coverage>(row.matchedStockJson,{}),c=v.coverage;
 if(!d||v.engine!=="RESPONSES"||v.sourceVersion!==s.sourceVersion||!c||c.id!==row.id||c.status!=="UNKNOWN"||c.basis!==SOURCE_FIRST_BASIS||c.fromStock!==null||c.toSource!==null||c.productId!==null||c.match!==null||c.requiredSourcingQty!==d.quantity||c.sourceDemandDigest!==d.demandDigest||row.inventoryStatus!=="UNCHECKED"||row.quantityFromStock!==0||row.matchedProductId!==null||row.stockMatchStatus!==null||row.stockIsStale)return null;
 const at=Date.parse(c.checkedAt??"");
 if(!row.inventoryCheckedAt||row.inventoryCheckedAt.getTime()!==at||!Number.isFinite(at)||at>now||freshnessMs!==null&&now-at>=freshnessMs)return null;
 return {...d,checkedAt:new Date(at).toISOString()};
}

/** Native RFQ and later dispatch guard. A scope claiming sourcing-first must
 * remain exact; switching the company to stock-first invalidates it. Old
 * physical-coverage plans do not gain a new authority from this helper. */
export async function sourceFirstPlanCoverage(tx:Pick<Prisma.TransactionClient,"organization"|"enquiryItem">,s:Omit<Scope,"inventoryMode">,lines:readonly {enquiryItemId:string;quantity:number;unit:string;toSource:number;fromStock:number;sourceFirstDemandDigest?:string}[],freshnessMs:number|null=900000){
 const ids=[...new Set(lines.map(l=>l.enquiryItemId))];if(!ids.length||ids.length>80||ids.length!==lines.length)return false;
 const [org,rows]=await Promise.all([tx.organization.findUnique({where:{id:s.org},select:{inventoryMode:true}}),tx.enquiryItem.findMany({where:{organizationId:s.org,enquiryId:s.enquiryId,id:{in:ids},retiredAt:null}})]);
 if(rows.length!==ids.length||!org)return false;
 for(const l of lines){
  const r=rows.find(x=>x.id===l.enquiryItemId)!;
  const basis=parseJson<Coverage>(r.matchedStockJson,{}).coverage?.basis;
  if(org.inventoryMode!=="SOURCING_FIRST"&&basis!==SOURCE_FIRST_BASIS&&l.sourceFirstDemandDigest===undefined)continue;
  // If the company is sourcing-first no line is allocated stock. Switching
  // either way requires a current source assessment, never an old send.
  const intent=sourceFirstSourcingIntent(r,{...s,inventoryMode:org.inventoryMode},Date.now(),freshnessMs);
  if(!intent||l.sourceFirstDemandDigest!==intent.demandDigest||l.quantity!==intent.quantity||l.toSource!==intent.quantity||l.fromStock!==0||procurementUnit(l.unit)!==intent.unit)return false;
 }
 return true;
}
