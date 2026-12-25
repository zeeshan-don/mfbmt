import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
const id=z.string().regex(/^[A-Za-z0-9_.:-]{1,180}$/);
const lookup=z.object({status:z.literal("PRELIMINARY_ONLY"),sendAllowed:z.literal(false),commercialUse:z.literal(false),qualifiedRecipients:z.literal(0),stockAssumed:z.literal(false),orderUnitAssumed:z.literal(false),lineIds:z.array(id).min(1).max(20),unmatchedLineIds:z.array(id).max(20),groupedClarificationDrafts:z.array(z.object({supplierId:id,lines:z.array(z.object({lineId:id,catalogueEvidence:id,matchBasis:z.enum(["EXPLICIT_VALVE_TYPE","CATEGORY_TOKEN_ONLY"])})).min(1).max(20)})).max(60)});
/** Durable internal evidence, NOT a recipient list, outbox, outreach grant, supplier
 * selection or purchase authority. Only server catalogue keys may be retained.
 * The caller has already rechecked the leased case, current source and authority. */
export async function retainPreliminaryDraftReceipt(tx:Prisma.TransactionClient,org:string,enquiryId:string,sourceId:string,version:string,value:unknown){
 const parsed=lookup.safeParse(value);if(!parsed.success||!/^[a-f0-9]{64}$/.test(version))return null;
 const p=parsed.data,keys=[...new Set(p.lineIds)].sort();if(keys.length!==p.lineIds.length||p.unmatchedLineIds.some(k=>!keys.includes(k))||p.groupedClarificationDrafts.some(g=>g.lines.some(l=>!keys.includes(l.lineId))))return null;
 const current=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:keys},retiredAt:null,sourceKey:{startsWith:"responses:"+sourceId+":"}},select:{id:true,unit:true,matchedStockJson:true}});
 const verified=new Map(current.map(r=>{let cover;try{cover=JSON.parse(r.matchedStockJson??"{}")}catch{return [r.id,null] as const}return [r.id,cover?.engine==="RESPONSES"&&cover?.sourceVersion===version&&["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(cover.coverage?.status)?{unitStated:!!r.unit}:null] as const;}));
 if(keys.some(k=>!verified.get(k)))return null;
 const groups=p.groupedClarificationDrafts.map(g=>({supplierId:g.supplierId,lines:g.lines.map(l=>({lineId:l.lineId,catalogueEvidence:l.catalogueEvidence,matchBasis:l.matchBasis,confirmOrderUnit:!verified.get(l.lineId)!.unitStated})).sort((a,b)=>a.lineId.localeCompare(b.lineId))})).sort((a,b)=>a.supplierId.localeCompare(b.supplierId));
 const payload={v:1,sourceId,sourceVersion:version,lineIds:keys,groups,unmatchedLineIds:[...p.unmatchedLineIds].sort(),kind:"UNSENT_CATALOGUE_CLARIFICATION",askAbout:["capability against requested specification","availability","price and quotation basis","lead time","deviations"],qualifiedRecipients:0,sendAllowed:false,commercialUse:false};
 const rid="prelim_"+createHash("sha256").update(JSON.stringify([org,enquiryId,payload])).digest("hex");await tx.sourcingEvent.createMany({data:[{id:rid,organizationId:org,enquiryId,type:"PRELIMINARY_CLARIFICATION_DRAFT",payloadJson:JSON.stringify(payload)}],skipDuplicates:true});return rid;
}
