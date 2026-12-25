import type { ExtractedTable } from "./documents-core";

export type QuoteObservation = {
  sourceId:string; rowNumber:number; sourceLine:number; description:string; quantity:number|null;
  unit:string; observedPrice:string; priceBasis:string|null; currency:string|null;
  rawCells:string[]; origin:"authored_text"|"document_table"|"image_transcript";
  sourceTable:string|null; priceLabel?:string; bounds?:number[]; pricingEligible:false;
};

// Commercial notation is an observation, not a payable amount. Preserve its
// punctuation; no locale or price calculation follows from a quote's format.
const amount=String.raw`(?:(?:0|[1-9]\d{0,8})(?:[.,]\d{1,6})?|[1-9]\d{0,2}(?:,\d{3}){1,2}(?:\.\d{1,6})?|[1-9]\d{0,2}(?:\.\d{3}){1,2}(?:,\d{1,6})?)`;
const units=String.raw`NOS?\.?|PCS?\.?|PIECES?|SETS?|EA(?:CH)?|KG|M|ROLLS?|PACKS?`;
const currency="(?:AED|USD|EUR|GBP|INR|SAR|QAR|OMR|KWD|BHD|CAD|AUD|CHF|CNY|JPY)";
const marker=String.raw`(?:`+currency+String.raw`|[$€£₹¥])`;
const iso=new RegExp("^"+currency+"$","i");
const number=new RegExp("^"+amount+"$");
const price=new RegExp("^(?:("+marker+")\\s*)?("+amount+")(?:\\s*("+marker+"))?$","i");
// The amount separator has a lexical boundary: a sign written adjacent to
// the following numeral cannot become a priced offer.
const authored=new RegExp(String.raw`^\s*(\d{1,3})\s*[.)]\s*(.{2,400}?)(?:\s*-\s+|(?<!\s)-(?=\d)|\s*[\u2013\u2014]\s*)(`+amount+String.raw`)\s*(`+units+String.raw`)(?:\s*-\s+|\s*[\u2013\u2014@]\s*)(?:(`+marker+String.raw`)\s*)?(`+amount+String.raw`)(?:\s*(`+marker+String.raw`))?\s+(EA(?:CH)?|/PC|PER PIECE|PER SET|/SET)\s*$`,"i");
const suggestsAuthoredRow=new RegExp(String.raw`^\s*\d{1,3}\s*[.)].{2,400}?[-\u2013\u2014\u2212]\s*\d[\d.,]*\s*(?:`+units+String.raw`)\s*[-\u2013\u2014\u2212@]`,"i");
const ordinal=/^[1-9]\d{0,2}$/;
const footer=/^(?:grand total|sub[ -]?total|total(?: before tax| after tax| incl vat| excl vat)?|amount due|vat|tax)$/i;

function quoteQuantity(raw:string):number|null|undefined{
 if(!number.test(raw))return undefined;
 if(/^[1-9]\d{0,2}[.,]\d{3}$/.test(raw))return null; // Could be 1.234 or 1,234.
 const comma=raw.lastIndexOf(","),dot=raw.lastIndexOf(".");
 let plain=raw;
 if(comma>=0&&dot>=0)plain=comma>dot?raw.replaceAll(".","").replace(",","."):raw.replaceAll(",","");
 else if(/^[1-9]\d{0,2}(?:[.,]\d{3}){2}$/.test(raw))plain=raw.replace(/[.,]/g,"");
 else plain=raw.replace(",",".");
 const qty=Number(plain);
 return Number.isFinite(qty)&&qty>0?qty:undefined;
}
function observedCurrency(...markers:Array<string|undefined>):string|null|undefined{
 const codes=markers.filter((s):s is string=>!!s&&iso.test(s)).map(s=>s.toUpperCase());
 if(new Set(codes).size>1)return undefined;
 const printedCode=codes[0];
 const compatible:Record<string,string[]>={
  "$":["USD","CAD","AUD"],"€":["EUR"],"£":["GBP"],"₹":["INR"],"¥":["CNY","JPY"],
 };
 if(printedCode&&markers.some(s=>s&&compatible[s]&&!compatible[s].includes(printedCode)))return undefined;
 return printedCode??null; // A bare currency symbol or tenant locale is not an ISO code.
}

export function quoteTextRows(body:string,sourceId:string):QuoteObservation[]{
 const rows:QuoteObservation[]=[];
 let summary=false;
 for(const [i,raw] of body.replace(/\r\n?/g,"\n").split("\n").entries()){
  const clean=raw.trim().replace(/^\*{1,2}|\*{1,2}$/g,"").replace(/\s*<https?:\/\/[^<>\s]+>\s*/gi," ").trim();
  const m=authored.exec(clean);
  if(!m){
   // Do not silently publish a seemingly complete prefix if an authored
   // numbered quote row is present but its price/currency could not be read.
   if(suggestsAuthoredRow.test(clean))return [];
   continue;
  }
  if(footer.test(m[2].trim())){summary=true;continue;}
  if(summary)return [];
  const quantity=quoteQuantity(m[3]),rowCurrency=observedCurrency(m[5],m[7]);
  if(!ordinal.test(m[1])||+m[1]!==rows.length+1||rows.length>=100||quantity===undefined||rowCurrency===undefined)return [];
  rows.push({sourceId,rowNumber:+m[1],sourceLine:i+1,description:m[2].trim(),quantity,unit:m[4],
   observedPrice:m[6],priceBasis:m[8],currency:rowCurrency,rawCells:[raw],
   origin:"authored_text",sourceTable:null,pricingEligible:false});
 }
 return rows;
}


export function quoteTableRows(table:ExtractedTable, sourceId:string,image=false):QuoteObservation[]{
 if(table.rows.length>100||table.workbook?.hidden||table.confidence==="LOW")return [];
 const h=table.header.map(x=>x.trim().toLowerCase().replace(/[\.#:]/g,"").replace(/\s+/g," "));
 const col=(re:RegExp)=>{const a=h.flatMap((s,i)=>re.test(s)?[i]:[]);return a.length===1?a[0]:a.length>1?-2:-1};
 const desc=col(/^(?:(?:material|item|product) )?description$/),qty=col(/^(?:qty|quantity|quoted quantity)$/),unit=col(/^(?:unit|uom|unit of measure)$/),pr=col(/^(?:unit )?price(?:\s*\((?:[a-z]{3}|[$€£₹¥])\))?$/),seq=col(/^(?:sr no|sl no|s no|no|line|item no)$/);
 if([desc,qty,unit,pr].some(i=>i<0)||seq===-2)return [];
 const rows:QuoteObservation[]=[];
 let summary=false,priorSourceLine=0;
 for(const r of table.rows){
  if(!Number.isInteger(r.rowNumber)||r.rowNumber<=priorSourceLine||r.cells.length!==h.length)return [];
  priorSourceLine=r.rowNumber;
  const cells=r.cells.map(s=>s.trim());
  // Summary labels are not products. Preserve preceding observations only
  // when the summaries really end the table, not when they interrupt it.
  if(footer.test(cells[desc])){summary=true;continue;}
  if(summary||r.merged)return [];
  const p=price.exec(cells[pr]),ordinalText=seq<0?String(rows.length+1):cells[seq],quantity=quoteQuantity(cells[qty]);
  if(!p||!ordinal.test(ordinalText)||quantity===undefined||
   !cells[desc]||cells[desc].length>500||!cells[unit]||cells[unit].length>24)return [];
  const n=Number(ordinalText);
  if(rows.length&&n!==rows.at(-1)!.rowNumber+1)return [];
  const rowCurrency=observedCurrency(p[1],p[3],/\(([^)]+)\)/.exec(h[pr])?.[1]);
  if(rowCurrency===undefined)return [];
  rows.push({sourceId,rowNumber:n,sourceLine:r.rowNumber,description:cells[desc],quantity,unit:cells[unit],
   observedPrice:p[2],priceBasis:/^unit price/.test(h[pr])?cells[unit]:null,currency:rowCurrency,rawCells:cells,
   origin:image?"image_transcript":"document_table",sourceTable:table.id,priceLabel:table.header[pr],pricingEligible:false});
 }
 return rows;
}
