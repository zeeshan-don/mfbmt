import path from "node:path";
import { db } from "../db";
import { env } from "../env";
import { procurementUnit } from "../catalog/procurementUnits";
import { availableQuantity,isStockStale } from "../inventory/matching";
import { readOrderedVisualCells } from "../intake/visualTableEvidence";
import { readDemandTable } from "../intake/procurementTable";
import { readIntactLocalRaster } from "./retainedTableObservation";
import { explicitSingleRasterRequest, type proveUnknownImageHold } from "./unknownSenderImageHold";
import {parseJson} from "../json";
import {reconcileLocalCount,type ResolvedImageCount} from "../intake/localQuantityCrop";

type MailAnchor=NonNullable<ReturnType<typeof proveUnknownImageHold>>;
export type FirstContactImageAnchor=Pick<MailAnchor,"enquiryId"|"contactId"|"messageId"|"senderSha"|"bodySha">&{
 files:Array<Pick<MailAnchor["files"][number],"id"|"sha256"|"sizeBytes"|"filename"|"format"|"width"|"height">>
};
type Anchor=FirstContactImageAnchor;
type Stored=Parameters<typeof readIntactLocalRaster>[0]&{enquiryId:string|null};
type Box={left:number;top:number;width:number;height:number};
type CatalogueRead={state:"UNKNOWN"|"EXACT_NAME_AND_UNIT";available:number|null;observedAt:string};
type LocalLine={ordinal:number;description:string;quantity:number;quantityLiteral:string;unit:string;bounds:Box[];
 catalogue:CatalogueRead};
export type FirstContactProducts={demandRows?:Array<import("../intake/procurementTable").DemandRow & {sourceDocumentId:string;filename:string;tableId:string;key:string}>;kind:"FIRST_CONTACT_LOCAL_TABLE";version:1;sourceSha:string;attachmentId:string;messageId:string;bodySha:string;
 senderSha:string;enquiryId:string;contactId:string|null;imageFrame?:{displayWidth:number;displayHeight:number;orientation:number;ocrScale:number};quantityRechecks?:ResolvedImageCount[];rows:LocalLine[]};
export const localProductsTitle="Products read locally";
export const localProductsDetail="Argus read the product table locally and checked your catalogue. These are source readings, not approved order lines. No external service, stock reservation or supplier outreach was used.";
// The message, independently of its attachment, must assign the single image to the current request.
// Do not silently discard a count or instructions in the body or infer demand from an issued quote.


export async function readFirstContactLocalProducts(input:{anchor:Anchor;authored:string;files:readonly Stored[];
 text:string;readOriginal:Parameters<typeof readIntactLocalRaster>[1]}):Promise<FirstContactProducts|null>{
 const {anchor}=input;
 if(!explicitSingleRasterRequest(input.authored)||input.files.length!==1||anchor.files.length!==1)return null;
 const f=input.files[0],ref=anchor.files[0];
 if(f.id!==ref.id||f.enquiryId!==anchor.enquiryId||f.messageId!==anchor.messageId||f.sha256!==ref.sha256||f.sizeBytes!==ref.sizeBytes)return null;
 const language=process.env.ARGUS_LOCAL_TABLE_OCR_DATA ||
   (env.OCR_PROVIDER!=="none"?path.join(env.OCR_LANG_PATH&&path.isAbsolute(env.OCR_LANG_PATH)?env.OCR_LANG_PATH:process.cwd(),"eng.traineddata"):undefined);
 const doc=await readIntactLocalRaster(f,input.readOriginal,ref.format,language,true);
 if(!doc||doc.receipt.width!==ref.width||doc.receipt.height!==ref.height)return null;
 const seen=readOrderedVisualCells(doc.passes,null,ref.width,ref.height,doc.scale);
 if(!seen)return null;
 const quantityRechecks=await reconcileLocalCount(input.text,seen.rows,doc.original,ref.width,ref.height,language);
 if(!quantityRechecks)return null;
 const table=readDemandTable({id:"first-contact-local-table",source:ref.filename,page:null,sheet:null,slide:null,header:seen.headers,
 rows:seen.rows.map((r,i)=>({rowNumber:i+1,cells:r.cells})),units:[],confidence:"HIGH"},true);
 if(!table.recognized||table.issues.length>0||table.rows.length!==seen.rows.length)return null;
 const rows:LocalLine[]=[];
 const checkedAt=new Date();
 for(const [i,r] of table.rows.entries()){
  const {cells,bounds}=seen.rows[i], n=Number(cells[2].replace(/,/g,""));
  if(r.issues.length||!r.unit||r.quantity!==n||!Number.isSafeInteger(n)||n<=0||r.description!==cells[1]||r.rowNumber!==i+1)return null;
  rows.push({ordinal:i+1,description:cells[1],quantity:n,quantityLiteral:cells[2],unit:cells[3],bounds,
   catalogue:{state:"UNKNOWN",available:null,observedAt:checkedAt.toISOString()}});
 }
 const checks=await readLocalCatalogue(rows);
 rows.forEach((row,i)=>{row.catalogue=checks[i];});
 return {demandRows:table.rows.map((r,i)=>({...r,sourceDocumentId:ref.id,filename:ref.filename,tableId:"first-contact-local-table",key:JSON.stringify([ref.id,"first-contact-local-table",r.rowNumber])})),kind:"FIRST_CONTACT_LOCAL_TABLE",version:1,sourceSha:ref.sha256,attachmentId:f.id,messageId:anchor.messageId,bodySha:anchor.bodySha,
   senderSha:anchor.senderSha,enquiryId:anchor.enquiryId,contactId:anchor.contactId,imageFrame:{displayWidth:ref.width,displayHeight:ref.height,orientation:doc.orientation,ocrScale:doc.scale},quantityRechecks,rows};
}

/** Read-only exact-name/unit evidence shared by the unauthorized contact intake readers. */
export async function readLocalCatalogue(input:readonly {description:string;unit:string}[]):Promise<CatalogueRead[]>{
 const checkedAt=new Date();
 const rows=input.map(r=>({...r,catalogue:{state:"UNKNOWN",available:null,observedAt:checkedAt.toISOString()} as CatalogueRead}));
 // One tenant-scoped, read-only lookup for the entire packet. No inventory mutation, pricing or commercial item allocation.
 const products=await db.product.findMany({where:{name:{in:[...new Set(rows.map(r=>r.description))]},isDemo:false},
  select:{name:true,unit:true,stocks:{select:{quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true,location:{select:{isDemo:true}}}}},take:121});
 if(products.length<121)for(const row of rows){
  const matches=products.filter(p=>p.name===row.description&&!!procurementUnit(p.unit)&&procurementUnit(p.unit)===procurementUnit(row.unit));
  if(matches.length!==1)continue;
  const stock=matches[0].stocks.filter(s=>!s.location.isDemo);
  if(!stock.length||stock.some(s=>s.lastUpdatedAt>checkedAt||isStockStale(s.lastUpdatedAt,checkedAt)||!Number.isFinite(s.quantityOnHand)||s.quantityOnHand<0||!Number.isFinite(s.quantityReserved)||s.quantityReserved<0))continue;
  const available=stock.reduce((v,s)=>v+availableQuantity(s.quantityOnHand,s.quantityReserved),0);
  if(Number.isFinite(available))row.catalogue={state:"EXACT_NAME_AND_UNIT",available,observedAt:checkedAt.toISOString()};
 }
 return rows.map(r=>r.catalogue);
}

// Call only after revalidating the current hold's inbound source, original file metadata and contact identity.
export function currentFirstContactProducts(json:string|null,anchor:Anchor|null):FirstContactProducts|null{
 const v=parseJson<{firstContactProducts?:FirstContactProducts}|null>(json,null)?.firstContactProducts;
 if(!v||!anchor||anchor.files.length!==1||v.version!==1||v.kind!=="FIRST_CONTACT_LOCAL_TABLE"||v.sourceSha!==anchor.files[0].sha256||
   v.attachmentId!==anchor.files[0].id||v.enquiryId!==anchor.enquiryId||v.contactId!==anchor.contactId||
   v.messageId!==anchor.messageId||v.bodySha!==anchor.bodySha||v.senderSha!==anchor.senderSha||
   !Array.isArray(v.rows)||v.rows.length<1||v.rows.length>30||!v.rows.every((r,i)=>r&&r.ordinal===i+1&&typeof r.description==="string"&&
   r.description.length>=5&&r.description.length<=360&&typeof r.unit==="string"&&!!procurementUnit(r.unit)&&Number.isSafeInteger(r.quantity)&&r.quantity>0&&
   typeof r.quantityLiteral==="string"&&/^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})$/.test(r.quantityLiteral)&&Number(r.quantityLiteral.replace(/,/g,""))===r.quantity&&
   Array.isArray(r.bounds)&&r.bounds.length===4&&r.catalogue&&
   Number.isFinite(Date.parse(r.catalogue.observedAt))&&(r.catalogue.state==="UNKNOWN"?r.catalogue.available===null:
     r.catalogue.state==="EXACT_NAME_AND_UNIT"&&typeof r.catalogue.available==="number"&&Number.isFinite(r.catalogue.available)&&r.catalogue.available>=0)))return null;
 return v;
}
