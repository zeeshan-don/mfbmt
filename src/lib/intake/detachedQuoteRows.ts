import type { ExtractedTable } from "./documents-core";

export type QuoteObservation = {
  sourceId:string; rowNumber:number; sourceLine:number; description:string; quantity:number;
  unit:string; observedPrice:string; priceBasis:string|null; currency:string|null;
  rawCells:string[]; origin:"authored_text"|"document_table"|"image_transcript";
  sourceTable:string|null; bounds?:number[]; pricingEligible:false;
};
const count=String.raw`(?:[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,8})(?:\.\d{1,4})?`;
const money=String.raw`(?:\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.\d{1,6})?`;
const currency="(?:AED|USD|EUR|GBP|INR|SAR|QAR|OMR|KWD|BHD|CAD|AUD|CHF|CNY|JPY)";
const numeric=(s:string)=>Number(s.replace(/,/g,""));
const isQuantity=new RegExp("^"+count+"$");
const price=new RegExp("^(?:("+currency+")\\s+)?("+money+")(?:\\s+("+currency+"))?$","i");
const authored=new RegExp("^\\s*(\\d{1,3})\\s*[.)]\\s*(.{2,400}?)\\s*[-–—]\\s*("+count+")\\s*(NOS?\\.?|PCS?\\.?|PIECES?|SETS?|EA(?:CH)?|KG|M|ROLLS?|PACKS?)\\s*[-–—@]\\s*(?:("+currency+")\\s+)?("+money+")(?:\\s+("+currency+"))?\\s+(EA(?:CH)?|/PC|PER PIECE|PER SET|/SET)\\s*$","i");
export function quoteTextRows(body:string,sourceId:string):QuoteObservation[]{
 const rows:QuoteObservation[]=[];
 for(const [i,raw] of body.replace(/\r\n?/g,"\n").split("\n").entries()){
  const clean=raw.trim().replace(/^\*{1,2}|\*{1,2}$/g,"").replace(/\s*<https?:\/\/[^<>\s]+>\s*/gi," ").trim();
  const m=authored.exec(clean); if(!m || (m[5]&&m[7]&&m[5].toUpperCase()!==m[7].toUpperCase()))continue;
  if(+m[1]!==rows.length+1 || rows.length>=100) return [];
  rows.push({sourceId,rowNumber:+m[1],sourceLine:i+1,description:m[2].trim(),quantity:numeric(m[3]),unit:m[4],
   observedPrice:m[6],priceBasis:m[8],currency:(m[5]||m[7])?.toUpperCase()??null,rawCells:[raw],
   origin:"authored_text",sourceTable:null,pricingEligible:false});
 }
 return rows;
}
export function quoteTableRows(table:ExtractedTable, sourceId:string,image=false):QuoteObservation[]{
 if(table.rows.length>100||table.workbook?.hidden||table.confidence==="LOW")return [];
 const h=table.header.map(x=>x.trim().toLowerCase().replace(/[\.#:]/g,"").replace(/\s+/g," "));
 const col=(re:RegExp)=>{const a=h.flatMap((s,i)=>re.test(s)?[i]:[]);return a.length===1?a[0]:-1};
 const desc=col(/^(?:(?:material|item|product) )?description$/),qty=col(/^(?:qty|quantity|quoted quantity)$/),unit=col(/^(?:unit|uom|unit of measure)$/),pr=col(/^(?:unit )?price(?:\s*\((?:[a-z]{3})\))?$/),seq=col(/^(?:sr no|sl no|s no|no|line|item no)$/);
 if([desc,qty,unit,pr].includes(-1))return [];
 const rows:QuoteObservation[]=[];
 for(const [i,r] of table.rows.entries()){
  if(r.merged||r.cells.length!==h.length)return [];
  const cells=r.cells.map(s=>s.trim()),p=price.exec(cells[pr]),n=seq<0?i+1:Number(cells[seq]);
  if(!p||!Number.isInteger(n)||n<1||n>999||(seq>=0&&i&&n!==rows[i-1].rowNumber+1)||
   !isQuantity.test(cells[qty])||!cells[desc]||cells[desc].length>500||!cells[unit]||cells[unit].length>24)return [];
  const currencies=[p[1],p[3],new RegExp("\\(("+currency+")\\)","i").exec(h[pr])?.[1]].filter(Boolean).map(s=>s!.toUpperCase());
  if(new Set(currencies).size>1)return [];
  rows.push({sourceId,rowNumber:n,sourceLine:r.rowNumber,description:cells[desc],quantity:numeric(cells[qty]),unit:cells[unit],
   observedPrice:p[2],priceBasis:/^unit price/.test(h[pr])?cells[unit]:null,currency:currencies[0]??null,rawCells:cells,
   origin:image?"image_transcript":"document_table",sourceTable:table.id,pricingEligible:false});
 }
 return rows;
}
