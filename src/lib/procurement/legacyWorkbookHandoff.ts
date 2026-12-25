import {createHash} from "node:crypto";
import {boundedBuyerWorkbook} from "./buyerWorkbookCells";
const effectNames=["nativeOwnership","threads","sourcingMessages","offers","directOutbound","approvals","quotations","buyerOffers","priceComparisons","decisionPackages","salesOrders"] as const;
type OldLine={id:string;lineNo:number;updatedAt:string;description:string;evidenceDescription:string;quantity:number|null;unit:string|null;sourceRow:number;sourceAttachmentId:string;sourceKey:string|null;confirmed:boolean};
export type LegacyWorkbookSnapshot={organizationId:string;enquiryId:string;messageId:string;attachmentId:string;sha256:string;hasArchived:boolean;observedUpdatedAt:string;rows:OldLine[];effects:Record<(typeof effectNames)[number],number>;plans:{id:string;hash:string;version:number;status:string;lineCount:number;supplierCount:number}[]};
/** Pure preflight: not an executor, live permit, ownership transfer, order, or authorization to
 * reopen a pause. Compare this digest under an enquiry lock before a separately authorized migration. */
export async function planLegacyWorkbookHandoff(snapshot:LegacyWorkbookSnapshot,original:Buffer){
 const fail=(s:string):never=>{throw Error("HANDOFF_"+s)};
 const {organizationId:org,enquiryId,messageId,attachmentId,rows}=snapshot;
 if(!org||!enquiryId||!messageId||!attachmentId||snapshot.hasArchived||!Number.isFinite(Date.parse(snapshot.observedUpdatedAt))||!rows.length||rows.length>100||new Set(rows.map(x=>x.id)).size!==rows.length)fail("INVALID_SCOPE");
 if(createHash("sha256").update(original).digest("hex")!==snapshot.sha256)fail("ORIGINAL_CHANGED");
 if(!effectNames.every(k=>snapshot.effects[k]===0)||Object.values(snapshot.effects).some(v=>v!==0)||snapshot.plans.some(p=>!p.id||!p.hash||p.status!=="FROZEN"||p.lineCount!==0||p.supplierCount!==0)||snapshot.plans.length>1)fail("EXISTING_EFFECTS");
 const source=await boundedBuyerWorkbook(original);if(!source||source.length!==rows.length)throw Error("HANDOFF_SOURCE_ROW_COUNT");
 const norm=(s:string)=>s.trim().replace(/\s+/g," ");
 const mappings=source.map((r,i)=>{
  const old=rows[i];if(!old||!old.id||old.confirmed||old.sourceKey?.startsWith("responses:")||old.lineNo!==i+1||old.sourceRow!==r.locator.row||old.sourceAttachmentId!==attachmentId||typeof old.description!=="string"||typeof old.evidenceDescription!=="string"||norm(old.description)!==norm(r.originalDescription)||norm(old.evidenceDescription)!==norm(r.originalDescription)||old.quantity!==Number(r.cells[2])||(old.unit??"")!==r.cells[3]||!Number.isFinite(Date.parse(old.updatedAt)))fail("UNVERIFIED_OR_EDITED_ROW");
  return {id:old.id,lineNo:old.lineNo,expectedOldKey:old.sourceKey,expectedOldUpdatedAt:old.updatedAt,newKey:"responses:"+messageId+":d:"+attachmentId+":"+(i+1),originalRow:r.locator.row,digest:r.digest,description:r.cells[1],quantity:old.quantity,unit:old.unit};
 });
 const digest=createHash("sha256").update(JSON.stringify(["verified-workbook-rebind-v1",org,enquiryId,messageId,attachmentId,snapshot.sha256,snapshot.observedUpdatedAt,snapshot.effects,snapshot.plans,mappings])).digest("hex");
 return {mode:"PLAN_ONLY" as const,organizationId:org,enquiryId,messageId,attachmentId,digest,mappings,oldEmptyPlanIds:snapshot.plans.map(p=>p.id),sendAllowed:false,approvalGranted:false};
}
