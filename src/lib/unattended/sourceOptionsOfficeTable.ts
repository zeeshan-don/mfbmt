import { extractExcel, extractPdf, type ExtractedTable } from "../intake/documents-core";

type Format = "PDF" | "XLSX";
type CellEvidence = { address:string; value:string|number };
type OfficeRow = {
 row:number; tableId:string; page:number|null; sheet:string|null;
 tableBounds?:NonNullable<ExtractedTable["pdf"]>["bounds"];
 cells:CellEvidence[];
};
type Result = { ok:true; matrix:string[][]; rows:OfficeRow[] } | { ok:false; note:string };

const quoteHeading=/^(?:(?:supplier|revised) )?(?:quotation|quote|offer)$/i;
const tokens=(s:string)=>s.normalize("NFC").trim().split(/\s+/).filter(Boolean).sort();
const column=(n:number)=>n<26?String.fromCharCode(65+n):"A"+String.fromCharCode(65+n-26);
const unsafe=(s:string)=>s.length>500||/^[=@]/.test(s.trim())||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);
const no=(note:string)=>({ok:false as const,note});
const matrixSafe=(rows:readonly string[][],min=5)=> {
 const header=rows[0];
 return rows.length>=2&&rows.length<=151&&header.length>=min&&header.length<=35&&header.every(v=>v.trim())&&
  rows.every(r=>r.length===header.length&&r.some(c=>c.trim())&&!r.some(unsafe));
};

function pdfTable(t:ExtractedTable,pages:Array<{page:number;text:string;ocr:boolean}>|undefined,heading:RegExp,min:number):Result {
 const matrix=[t.header,...t.rows.map(r=>r.cells)];
 if(!t.pdf||t.page!==1||t.sheet!==null||pages?.length!==1||pages[0].ocr||t.pdf.headerRows.length!==1||
    t.pdf.notes?.length||t.pdf.continuedFrom||t.confidence!=="HIGH"||!matrixSafe(matrix,min)||
    t.rows.some((r,k)=>r.merged||r.rowNumber!==k+2))
   return no("A single unambiguous page-one table with one header is required.");
 const pageLines=pages[0].text.trim().split(/\r?\n/);
 if(heading.test(pageLines[0]?.trim()))pageLines.shift();
 // Do not silently discard another value or qualification outside the
 // table. Every remaining native page token must occur in a retained cell.
 if(tokens(pageLines.join(" ")).join("\n")!==tokens(matrix.flat().join(" ")).join("\n"))
   return no("The PDF contains text outside its quote table or has conflicting layout evidence.");
 return {ok:true,matrix,rows:t.rows.map(r=>({
   row:r.rowNumber,tableId:t.id,page:t.page,sheet:null,tableBounds:t.pdf!.bounds,
   cells:r.cells.map((value,j)=>({address:"column "+(j+1)+", row "+r.rowNumber,value})),
 }))};
}

function workbookTable(t:ExtractedTable,heading:RegExp,min:number):Result {
 if(!t.sheet||t.page!==null||t.pdf||!t.workbook||t.workbook.hidden)
   return no("A single visible worksheet with one quote table is required.");
 const workbook=t.workbook.rows;
 if(workbook.length<2||workbook.length>152||workbook.some((r,k)=>r.rowNumber!==k+1||
    r.hidden||Object.values(r.cells).some(c=>c.formula||c.mergedFrom||c.hidden)))
   return no("The workbook contains extra, hidden, merged, formula-based or discontinuous quote data.");
 // Use the original written supplier columns rather than the buyer BOQ
 // parser's generic multi-row header heuristic. The option reader validates
 // the named offer fields after the original cells have been bound.
 const titleCells=Object.values(workbook[0].cells).filter(c=>c.value!==null&&String(c.value).trim());
 const sheetsRows=titleCells.length===1&&heading.test(String(titleCells[0].value).trim())?workbook.slice(1):workbook;
 if(sheetsRows.length<2||sheetsRows.length>151)return no("The worksheet does not have one bounded quote table.");
 const width=Math.max(0,...Object.keys(sheetsRows[0].cells).map(Number));
 if(width<min||width>35)return no("The worksheet has unsupported quote columns.");
 const matrix:string[][]=[],evidence:OfficeRow[]=[];
 for(const [k,r] of sheetsRows.entries()){
   if(Object.keys(r.cells).some(key=>Number(key)>width))return no("Some spreadsheet cells are outside the visible quote table.");
   const cells:CellEvidence[]=[];
   for(let j=0;j<width;j++){
     const found=r.cells[j+1],address=column(j)+r.rowNumber;
     if(!found){cells.push({address,value:""});continue;}
     if(found.address!==address||!(typeof found.value==="string"||typeof found.value==="number"))
       return no("Some worksheet values do not match their original source cells.");
     cells.push({address,value:found.value});
   }
   matrix.push(cells.map(c=>String(c.value).trim()));
   if(k>0)evidence.push({row:r.rowNumber,tableId:t.id,page:null,sheet:t.sheet,cells});
 }
 if(!matrixSafe(matrix,min))return no("The quotation table has uncertain layout, unsupported cells or a missing row.");
 return {ok:true,matrix,rows:evidence};
}

/** These native table cells are retained as supplier options, never used
 * to authorize prices, changes or purchases. */
export async function readOfficeOptionTable(raw:Buffer,format:Format,purpose:"SUPPLIER_QUOTE"|"BUYER_RFQ"="SUPPLIER_QUOTE"):Promise<Result>{
 const heading=purpose==="BUYER_RFQ"?/^(?:request for quot(?:e|ation)|RFQ|bill of quantities|enquiry)$/i:quoteHeading,min=purpose==="BUYER_RFQ"?3:5;
 const a=format==="PDF"?await extractPdf(raw,{nativeTextOnly:true,pageLimit:1}):await extractExcel(raw);
 if(a.status!=="TEXT_OK"||a.unreadable||a.ocrUsed||a.encrypted||a.images?.length||a.imagePages?.length||
   a.pageCount!==1||a.metadata?.skippedPages||a.metadata?.skippedSheets||a.metadata?.skippedRows||a.metadata?.formulaCount||
   a.metadata?.tableReviewPages||a.metadata?.textFailurePages||(a.tables?.length??0)!==1)
   return no("The quotation is not one complete native PDF table or worksheet. The original remains attached; no terms were inferred.");
 return format==="PDF"?pdfTable(a.tables![0],a.pages,heading,min):workbookTable(a.tables![0],heading,min);
}
