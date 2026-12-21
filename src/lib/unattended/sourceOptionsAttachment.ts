import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { parseInboundBody } from "../email/inboundBody";
import { assertAllowedUpload, readAttachment, saveBuffer, storageDriver } from "../storage";
import { buildTenantAttachmentKey } from "../storage-config";
import { readOptionMatrices } from "./sourceOptionsReplyRows";
import { readOfficeOptionTable } from "./sourceOptionsOfficeTable";
import type { OptionMember } from "./sourceOptionsGroup";
const sha=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const okCover=(s:string)=>/^(?:(?:dear|hello|hi)\s+(?:team|sir|procurement)[,.!]?\s*)?(?:(?:please |kindly )?(?:find|see) (?:our |the )?attached (?:our |the )?(?:supplier )?(?:quotation|quote|offer)(?: (?:as requested|for your review))?|(?:our |the )?(?:quotation|quote|offer) (?:is )?attached)[.,!]*(?:\s+(?:thanks|thank you|regards)[.,!]*)?$/i.test(s.replace(/\s+/g," ").trim());
type FileIn={filename:string;buffer:Buffer};
type Context={organizationId:string;provider:string;externalMessageId:string;receivedAt:Date;body:string;html?:string|null;
 members:OptionMember[];files:FileIn[];incomplete:boolean};
export async function readRecordedAttachmentOptions(i:Context){
 const empty=readOptionMatrices([],i.members);
 const base={...empty,documents:[] as {filename:string;sha256:string;size:number;status:string}[]};
 const no=(note:string)=>({proposals:base,state:"UNRESOLVED" as const,note,files:[] as {filename:string;storedName:string;mimeType:string;detectedMime:string;
 storagePath:string;sha256:string;sizeBytes:number;extractionStatus:string;processingStatus:string;extractionNote:string}[]});
 if(i.files.length!==1||i.incomplete)return no("The supplier attachment set is incomplete or contains multiple documents; no offer was inferred.");
 if(storageDriver!=="local"||!i.members.length)return no("The attachment cannot be retained and read in this local evidence lane.");
 const {filename,buffer}=i.files[0];
 const lower=filename.toLowerCase();
 const extension=lower.match(/\.(csv|tsv|pdf|xlsx)$/)?.[1];
 if(!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>128*1024||!/^[\-\w() .]{1,110}\.(?:csv|tsv|pdf|xlsx)$/i.test(filename)||!extension)return no("This attachment format or size is not supported by the local tabular offer reader.");
 const check=assertAllowedUpload(buffer,filename);
 if(!check.ok||check.filename!==filename)return no("The attachment did not pass the file-type and size checks.");
 if(check.detection?.format!==extension.toUpperCase()||check.detection.extensionMismatch)return no("Filename and decoded document type disagree.");
 const hash=sha(buffer),id=sha(JSON.stringify(["local-options-doc-v1",i.organizationId,i.provider,i.externalMessageId,filename,hash]));
 const key=buildTenantAttachmentKey(i.organizationId,id,i.receivedAt.toISOString().slice(0,7),"."+extension);
 let raw:Buffer;
 try{
  const saved=await saveBuffer(buffer,key,check.mime);raw=await readAttachment(key);
  if(saved.sha256!==hash||raw.length!==buffer.length||sha(raw)!==hash)return no("The stored attachment could not be verified against the received bytes.");
 }catch{return no("The supplier attachment could not be saved or read locally.");}
 const file={filename,storedName:key.split("/").at(-1)!,mimeType:check.mime,detectedMime:check.mime,storagePath:key,sha256:hash,sizeBytes:raw.length,
 extractionStatus:"FAILED",processingStatus:"NEEDS_REVIEW",extractionNote:"Supplier option evidence only. No transaction authorization."};
 const current=await parseInboundBody({plain:i.body,html:i.html,authoredReplyOnly:true});
 const ret=(note:string)=>({...no(note),proposals:{...base,documents:[{filename,sha256:hash,size:raw.length,status:"UNRESOLVED"}]},
 files:[{...file,extractionNote:note}]});
 if(!okCover(current.text)||current.tables.length)return ret("The current cover message does not unambiguously identify the attachment as its sole quotation.");
 let cells:string[][];
 let nativeOffice:Awaited<ReturnType<typeof readOfficeOptionTable>>|null=null;
 if(extension==="pdf"||extension==="xlsx"){
  nativeOffice=await readOfficeOptionTable(raw,extension==="pdf"?"PDF":"XLSX");
  if(!nativeOffice.ok)return ret(nativeOffice.note);
  cells=nativeOffice.matrix;
 }else try{
  const txt=new TextDecoder("utf-8",{fatal:true}).decode(raw);
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(txt))return ret("The attachment contains unsupported control characters.");
  cells=parse(txt,{delimiter:lower.endsWith(".csv")?",":"\t",bom:true,skip_empty_lines:true,relax_column_count:false,max_record_size:8000});
 }catch{return ret("The file could not be decoded as a complete UTF-8 quotation table.");}
 if(cells.length<2||cells.length>151||cells[0].length>35||cells.some(row=>row.some(c=>c.length>500||/^[=@]/.test(c.trim()))))return ret("The full attachment table cannot be safely interpreted.");
 const extracted=readOptionMatrices([cells],i.members);
 if(!extracted.rows.length)return ret("No offered row could be linked to a requested item from this document.");
 const unanswered=i.members.filter(m=>!extracted.rows.some(r=>r.lineId===m.lineId)).map(m=>m.lineId);
 const complete=extracted.rows.length===cells.length-1&&extracted.unboundRows===0&&extracted.rows.every(r=>r.unitPrice!==null&&r.currency!==null&&r.quotedQty!==null&&r.quotedUnit!==null);
 const state=complete?"COMPLETE" as const:"PARTIAL" as const;
 const note=complete?"Every attachment row was read as a nonbinding supplier option.":"Some attachment rows lack an unambiguous RFQ line or stated commercial fields. The original file and recognized rows are retained; pricing remains blocked.";
 return {state,note,files:[{...file,extractionStatus:complete?"TEXT_OK":"NEEDS_REVIEW",processingStatus:complete?"COMPLETED":"PARTIAL",extractionNote:note}],
 proposals:{...extracted,unansweredLineIds:unanswered,responseCoverage:unanswered.length?"PARTIAL_RFQ_RESPONSE":"ALL_RFQ_LINES_REPRESENTED",documents:[{filename,sha256:hash,size:raw.length,status:state}],rows:extracted.rows.map(r=>({...r,locator:{...r.locator,...(nativeOffice?.ok?nativeOffice.rows[r.locator.row-2]:{}),filename,attachmentSha256:hash}}))}};
}

