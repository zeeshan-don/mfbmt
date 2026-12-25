import sharp from "sharp";
import { db } from "../db";
import { keyBelongsToOrganization,readAttachment } from "../storage";
import { explicitSingleRasterRequest } from "../workflow/unknownSenderImageHold";
import { readIntactLocalRaster,nativeTableLanguagePath } from "../workflow/retainedTableObservation";
import { readOrderedVisualCells } from "../intake/visualTableEvidence";

type RasterRows=NonNullable<ReturnType<typeof readOrderedVisualCells>>["rows"];
export type RasterProof={frame?:1;width?:number;height?:number;orientation?:number;id:string;sha256:string;version:string;image:string;rows:RasterRows;declared?:{count:number;filename:string;bodySha256:string};pair?:{digest:string;offset:number;files:{id:string;sha256:string;rows:RasterRows}[]}};
type Source={sourceId:string;sourceVersion:string;body:string;hasQuotedHistory:boolean;allowImageProcessing:boolean;attachments:Array<{id:string;sha256:string;mediaType:string}>};
// The only released pixels are four locally verified table cells per row. Headers, page margins,
// adjacent material, embedded file metadata and unrelated correspondence do not cross the boundary.
export async function approvedRaster(org:string,enquiryId:string,src:Source):Promise<RasterProof|null>{
 if(!src.allowImageProcessing||src.hasQuotedHistory||src.attachments.length!==1||!(explicitSingleRasterRequest(src.body)||/^(?:please|kindly) quote all items in the attached (?:image|photo|table)[.!]?$/i.test(src.body.trim())))return null;
 const a=src.attachments[0],fmt=a.mediaType==="image/jpeg"?"JPEG":a.mediaType==="image/png"?"PNG":null;
 if(!fmt)return null;
 const file=await db.attachment.findFirst({where:{id:a.id,organizationId:org,messageId:src.sourceId,enquiryId,sha256:a.sha256},select:{id:true,messageId:true,sha256:true,sizeBytes:true,storagePath:true}});
 if(!file||keyBelongsToOrganization(file.storagePath,org).ownership!=="owned")return null;
 const doc=await readIntactLocalRaster(file,readAttachment,fmt,nativeTableLanguagePath(),true);
 if(!doc)return null;
 const {width:w,height:h}=doc.receipt;
 const observed=readOrderedVisualCells(doc.passes,null,w,h,doc.scale);
 if(!observed||observed.rows.length>20||observed.rows.some(r=>r.cells.some(c=>/@|https?:|www\.|\b(?:ignore|override|password|recipient|email|phone|send to|instructions?)\b/i.test(c))))return null;
 const oriented=await sharp(doc.original,{limitInputPixels:4000000,failOn:"warning"}).rotate().flatten({background:"#fff"}).png().toBuffer();
 const patches:sharp.OverlayOptions[]=[];
 for(const r of observed.rows)for(const box of r.bounds){
  const left=Math.max(0,Math.floor(box.left*w)-1),top=Math.max(0,Math.floor(box.top*h)-1);
  const width=Math.min(w-left,Math.ceil((box.left+box.width)*w)-left+1),height=Math.min(h-top,Math.ceil((box.top+box.height)*h)-top+1);
  if(width<1||height<1)return null;
  patches.push({left,top,input:await sharp(oriented).extract({left,top,width,height}).png().toBuffer()});
 }
 const png=await sharp({create:{width:w,height:h,channels:3,background:"#fff"}}).composite(patches).png().toBuffer();
 if(png.length>1000000)return null;
 return {id:file.id,sha256:file.sha256,version:src.sourceVersion,rows:observed.rows,image:"data:image/png;base64,"+png.toString("base64")};
}
