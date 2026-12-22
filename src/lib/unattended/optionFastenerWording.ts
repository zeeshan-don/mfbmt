/**
 * Closed lexical equivalence for a single metric bolt catalogue row. This
 * does not run the defaulting parser or resolve exact SKU identity. Unknown
 * words, alternatives, assembly roles and missing written fields are not
 * consumed; no tokens may be borrowed from another physical row.
 */
type Field="family"|"material"|"diameter"|"length"|"series"|"thread"|"pitch"|"standard";
type Facts=Partial<Record<Field,string>>;
const required:readonly Field[]=["family","material","diameter","length","series","thread"];
const sameRow=(s:string)=>s.normalize("NFC").toLowerCase().replace(/[‐‑]/g,"-").trim();
const number=(s:string)=>s.replace(/^0+(?=\d)/,"").replace(/(\.\d*?)0+$/,"$1").replace(/\.$/,"");
const metric=/^m(\d{1,3}(?:\.\d{1,3})?)\s*[x×]\s*(\d{1,4}(?:\.\d{1,3})?)\s*(?:mm|millimetres?|millimeters?)(?=$|[\s,;:|.])/;
const diameter=/^m(\d{1,3}(?:\.\d{1,3})?)(?:\s+(?:nominal\s+)?diameter)?(?=$|[\s,;:|.])/;
const length=/^(?:length\s*[:=]?\s*(\d{1,4}(?:\.\d{1,3})?)\s*(?:mm|millimetres?|millimeters?)|(\d{1,4}(?:\.\d{1,3})?)\s*(?:mm|millimetres?|millimeters?)\s+(?:long|length))(?=$|[\s,;:|.])/;
const pitch=/^(?:thread\s+)?pitch\s*[:=]?\s*(\d{1,2}(?:\.\d{1,3})?)\s*(?:mm|millimetres?|millimeters?)(?=$|[\s,;:|.])/;
const stainless=/^(?:ss\s*(304l?|316l?)|stainless\s+steel\s+(?:grade\s+)?(304l?|316l?)|(304l?|316l?)\s+stainless\s+steel)(?=$|[\s,;:|.])/;
const standard=/^(din|iso)\s+([1-9]\d{1,4})(?=$|[\s,;:|.])/;
const statements:ReadonlyArray<readonly [Field,string,RegExp]>=[
 ["family","HEX_BOLT",/^(?:hex(?:agon(?:al)?)?[- ](?:head[- ])?)bolts?\b/],
 ["family","BOLT",/^bolts?\b/],
 ["material","SS",/^(?:ss|stainless\s+steel)\b/],
 ["material","MS",/^(?:ms|mild\s+steel)\b/],
 ["material","CS",/^(?:cs|carbon\s+steel)\b/],
 ["series","METRIC_COARSE",/^metric\s+coarse\b/],
 ["series","METRIC_FINE",/^metric\s+fine\b/],
 ["thread","FULL",/^(?:full(?:y)?[- ]thread(?:ed)?|full-length\s+thread)\b/],
 ["thread","PARTIAL",/^(?:partial(?:ly)?[- ]thread(?:ed)?|part[- ]threaded)\b/],
 ["thread","HALF",/^half[- ]thread(?:ed)?\b/],
];

function parse(s:string, listing:boolean):Facts|null {
 if(!s.trim() || s.length>260 || /[\r\n]/.test(s))return null;
 let rest=sameRow(s);
 if(listing)rest=rest.replace(/^(?:we\s+(?:supply|manufacture|distribute|sell|stock)\s+|(?:product|description)\s*:\s*)/,"")
   .replace(/\s+for sale[.]?$/,"");
 rest=rest.replace(/[.]$/,"");
 const facts:Facts={};
 const consume=(m:RegExpExecArray,values:Array<[Field,string]>)=>{
  if(values.some(([k,v])=>facts[k]!==undefined||!v||v==="0"))return false;
  for(const [k,v] of values)facts[k]=v;
  rest=rest.slice(m[0].length).replace(/^[\s,;:|]+/,"");
  return true;
 };
 for(let i=0;rest&&i<12;i++){
  const pair=metric.exec(rest),diam=diameter.exec(rest),len=length.exec(rest),pt=pitch.exec(rest),steel=stainless.exec(rest),std=standard.exec(rest);
  if(pair){if(!consume(pair,[["diameter",number(pair[1])],["length",number(pair[2])]]))return null;continue;}
  if(diam){if(!consume(diam,[["diameter",number(diam[1])]]))return null;continue;}
  if(len){if(!consume(len,[["length",number(len[1]??len[2])]]))return null;continue;}
  if(pt){if(!consume(pt,[["pitch",number(pt[1])]]))return null;continue;}
  if(steel){if(!consume(steel,[["material","SS"+(steel[1]??steel[2]??steel[3])]]))return null;continue;}
  if(std){if(!consume(std,[["standard",std[1]+" "+std[2]]]))return null;continue;}
  const token=statements.map(([key,value,pattern])=>({key,value,m:pattern.exec(rest)})).find(x=>x.m);
  if(!token?.m||!consume(token.m,[[token.key,token.value]]))return null;
 }
 return !rest&&required.every(k=>facts[k]!==undefined)?facts:null;
}

/** Null means buyer wording outside the grammar, not a failed match. Only
 * that case may retain the existing literal check. With explicitly supported
 * wording, conflicts and incomplete rows must not fall back to a substring. */
export function compareExplicitOptionWording(description:string,listing:string):boolean|null {
 const buyer=parse(description,false);
 if(!buyer)return null;
 return listing.split(/\r?\n/).some(row=>{
  const seller=parse(row,true);
  return seller!==null&&Object.entries(buyer).every(([key,value])=>seller[key as Field]===value);
 });
}
