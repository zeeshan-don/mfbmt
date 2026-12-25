import {sha256} from "../crypto";
import {keyBelongsToOrganization,readAttachment} from "../storage";
import {decisiveCurrentIntent,currentMessageScope} from "../ai/currentMessageIntent";
import {detectDocumentFormat} from "./formats";
import {quoteTextRows,quoteTableRows,type QuoteObservation} from "./detachedQuoteRows";
import {transcribeQuoteGrid} from "./detachedQuoteGrid";
import type {ExtractedTable} from "./documents-core";
export type QuoteFile={id:string;organizationId:string;messageId:string|null;filename:string;storagePath:string;sha256:string;sizeBytes:number};
export async function observeDetachedQuote(input:{body:string;hasHistory:boolean;messageId:string;organizationId:string;files:QuoteFile[];bodyTables:ExtractedTable[]}){
 if(decisiveCurrentIntent({hasAttachments:input.files.length>0},currentMessageScope(input.body,null,"EMAIL"))?.classification!=="SUPPLIER")return null;
 const sourceId="authored:"+sha256(input.body), tableRows=!input.hasHistory&&input.bodyTables.length===1?quoteTableRows(input.bodyTables[0],sourceId):[];
 const rows:QuoteObservation[]=tableRows.length?tableRows:quoteTextRows(input.body,sourceId);
 const documents:Array<{sourceId:string;status:string}>=[];
 if(input.files.length===1&&!input.hasHistory&&/\battach(?:ed|ment)\b/i.test(input.body)){
  const f=input.files[0],source="attachment:"+f.sha256;
  if(f.messageId===input.messageId&&f.organizationId===input.organizationId&&f.sizeBytes>0&&f.sizeBytes<=4_000_000&&keyBelongsToOrganization(f.storagePath,input.organizationId).ok){
   let state="no_verified_table";try{const bytes=await readAttachment(f.storagePath);
    if(bytes.length!==f.sizeBytes||sha256(bytes)!==f.sha256)state="source_mismatch";
    else{const format=detectDocumentFormat(bytes,f.filename).format;let derived:QuoteObservation[]=[];
      if(format==="JPEG"||format==="PNG")derived=await transcribeQuoteGrid(bytes,format,source);
      else if(format==="CSV"||format==="TSV"){const {extractCsv}=await import("./documents-core");const document=await extractCsv(bytes,f.filename);
       if(!document.unreadable&&document.tables?.length===1)derived=quoteTableRows(document.tables[0],source)}
      if(derived.length){rows.push(...derived);state="transcribed"}
    }
   }catch{state="reader_unavailable"}documents.push({sourceId:source,status:state})
  }
 }
 return {version:1,kind:"detached_quote_observations",sourceId,pricingEligible:false,rows,documents};
}