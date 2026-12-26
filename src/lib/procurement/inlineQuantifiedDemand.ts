import {procurementUnit} from "../catalog/procurementUnits";
import {finalizeItems} from "../ai/extract";
import {ambiguousInlineOrderQuantities} from "../intake/orderQuantityNotation";
import {emailCountProof} from "../intake/emailCountEvidence";

type InlineRow={sourceLine:number;description:string;quantityText:string;unitText:string;rawText:string;quantityAmbiguous?:true;unitUnstated?:true};
type Observation={kind:"verified";row:InlineRow}|{kind:"unresolved";sourceLine:number}|null;
const countUnits=new Set(["pcs","set","box","pack","kit","roll","pair","bundle","bag","lot","dozen"]);
const noDemand=/[@\x00-\x1f\x7f]|https?:|www\.|\[contact withheld\]|\b(?:ignore|override|instruct(?:ion|ions)|password|recipient|forward|contact|send|deliver|payment|price|offer|previous|prior|old|earlier|revised|instead|reference|except|exclude|cancel|not required|do not|and|or|either|qty|quantity|total)\b/i;
const norm=(v:string)=>v.trim().replace(/\s+/g," ");
const directQuote=/^(?:(?:please|kindly)\s+quote|(?:could|would|can)\s+you\s+(?:please\s+)?quote)\s+(?:us\s+)?/i;
/** A direct authored one-sentence request may include its only ordered count.
 * No parsing of a greeting, signature, previous offer, quoted history, conditional,
 * ambiguous count/unit, multiple products or unclear numerical grouping. A bounded
 * direct count with no written unit is retained as unknown, not normalized. The planner
 * still decides DEMAND; the writer independently binds the exact literal fields. */
export function inlineQuantifiedRequest(body:string,hasQuotedHistory=false):Observation{
 const lines=body.split(/\r?\n/).map((line,i)=>({line,i})).filter(x=>x.line.trim().length);
 if(lines.length!==1)return null;
 const {line,i}=lines[0],text=norm(line);
 const request=directQuote.exec(text);if(!request||!/^\d/.test(text.slice(request[0].length)))return null;
 // A simple quote request accompanying an attachment is not an ambiguous body row.
 const hold={kind:"unresolved" as const,sourceLine:i+1};
 if(hasQuotedHistory||text.length>440)return hold;
 const m=/^([1-9]\d{0,8}(?:\.\d{1,4})?)\s+([a-z][a-z0-9.]{0,15})\s+([A-Za-z0-9][\x20-\x7e]*)$/i.exec(text.slice(request[0].length));
 const explicit=m?literalInline(m,line,i+1,false):null;if(explicit?.kind==="verified")return explicit;
 return unitlessDirectCount(text.slice(request[0].length),line,i+1)??hold;
}
/** Preserve the exact count and description from a direct current request. The
 * existing count evidence validator guards a unique literal phrase against
 * packaging/alternative ambiguity; the unit still remains unknown. A trailing
 * simple delivery location is not part of the product description. */
function unitlessDirectCount(text:string,rawText:string,sourceLine:number):Observation{
 const m=/^([1-9]\d{0,8})\s+([A-Za-z0-9][\x20-\x7e]*)$/.exec(text);if(!m)return null;
 const quantityText=m[1],description=m[2].replace(/[.?]$/,"").replace(/,\s*for\s+delivery\s+to\s+[A-Za-z][A-Za-z .'-]{0,55}$/i,"").trim();
 const first=description.split(/\s+/)[0]?.replace(/[,.;:]$/,"");
 if(!first||procurementUnit(first)||/^(?:mm|cm|m|mtr|metres?|meters?|in|inch(?:es)?|ft|feet|kg|g|gram|lb|lbs|l|ml|sqm|m2|m3|%|aed|usd)$/i.test(first)||description.length<5||description.includes(";")||noDemand.test(description)||/\b(?:delivery|deliver|shipment|including|includes?)\b/i.test(description)||!/[A-Za-z]/.test(description))return null;
 for(const x of description.matchAll(/(?:^|\s)\d+(?:[.,]\d+)?\s*([a-z][a-z0-9.]*)\b/gi)){const u=procurementUnit(x[1]);if(u&&countUnits.has(u))return null;}
 const alloys=new Set([...description.matchAll(/\b(?:SS\s*[- ]?\s*|stainless\s+steel\s+)(304L?|316L?)\b/gi)].map(x=>x[1].toUpperCase()));if(alloys.size>1)return null;
 const quote=quantityText+" "+description;
 if(!emailCountProof({sourceRef:"Email body",description,quantity:Number(quantityText),unit:null,evidence:[{field:"countUnit",value:"pcs",sourceRef:"Email body",quote}]},rawText))return null;
 return {kind:"verified",row:{sourceLine,description,quantityText,unitText:"",rawText,unitUnstated:true}};
}
function literalInline(m:RegExpExecArray,rawText:string,sourceLine:number,quantityAmbiguous:boolean):Observation{
 const [,quantityText,unitText,fragment]=m,unit=procurementUnit(unitText),description=fragment.replace(/[.?]$/,"").trim();
 const hold={kind:"unresolved" as const,sourceLine};
 if(!unit||!countUnits.has(unit)||description.length<3||description.includes(";")||noDemand.test(description)||!/[a-z]/i.test(description))return hold;
 // A second written discrete order count means this is not a single literal row.
 for(const x of description.matchAll(/(?:^|\s)\d+(?:[.,]\d+)?\s*([a-z][a-z0-9.]*)\b/gi)){const u=procurementUnit(x[1]);if(u&&countUnits.has(u))return hold;}
 const alloy=new Set([...description.matchAll(/\b(?:SS\s*[- ]?\s*|stainless\s+steel\s+)(304L?|316L?)\b/gi)].map(x=>x[1].toUpperCase()));
 if(alloy.size>1)return hold;
 return {kind:"verified",row:{sourceLine,description,quantityText,unitText,rawText,...(quantityAmbiguous?{quantityAmbiguous:true as const}:{})}};
}
/** Authenticated native adapter supplies only the retained current authored
 * body, never the unscoped conversation. Exact explicit prose continuation
 * lines are independent requests; ambiguous comma amounts retain the written
 * product and unit but not an invented numeric order quantity. */
export function inlineAuthoredOrderRows(body:string):NonNullable<Observation>[]|null{
 const lines=body.split(/\r?\n/).map((line,i)=>({line,n:i+1,text:norm(line)})).filter(x=>x.text.length);
 if(!lines.length||lines.length>20||!/^\s*(?:please|kindly)\s+quote\s+(?:us\s+)?\d/i.test(lines[0].text)||lines.slice(1).some(x=>!/^also\s+quote\s+\d/i.test(x.text)))return null;
 const rows=lines.map((x,i)=>{
  const hold={kind:"unresolved" as const,sourceLine:x.n};
  if(x.text.length>440)return hold;
  const text=i?x.text.replace(/^also\s+quote\s+/i,"Please quote "):x.text;
  const m=/^(?:please|kindly)\s+quote\s+(?:us\s+)?([1-9]\d{0,8}(?:\.\d{1,4})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?)\s+([a-z][a-z0-9.]{0,15})\s+([A-Za-z0-9][\x20-\x7e]*)$/i.exec(text);
  if(!m)return hold;
  const amount=Number(m[1].replace(/,/g,""));
  if(!Number.isFinite(amount)||amount<=0||amount>Number.MAX_SAFE_INTEGER)return hold;
  return literalInline(m,x.line,x.n,false)??hold;
 });
 // Locale evidence may come only from independently bound order tokens, never a product capacity, price, or technical dimension.
 const ambiguous=ambiguousInlineOrderQuantities(rows.flatMap(r=>r.kind==="verified"?[r.row.quantityText+" "+r.row.unitText]:[]).join("\n"));
 return rows.map(r=>r.kind==="verified"&&ambiguous.some(t=>t.raw===r.row.quantityText&&t.unit===procurementUnit(r.row.unitText))?{...r,row:{...r.row,quantityAmbiguous:true as const}}:r);
}
export type InlineRequestRow=InlineRow;
/** Existing deterministic catalog normalization applied only to a verified literal
 * description, not model-generated attributes or an inference about order units. */
export function inlineLiteralTechnicalFields(row:InlineRow){
 const [draft]=finalizeItems([{description:row.description,quantity:row.quantityAmbiguous?null:Number(row.quantityText.replace(/,/g,"")),unit:row.unitText,sourceRef:"Email body",missingFields:[],confidence:{}}],{strictUnits:true});
 if(!draft)return {};
 // Preserve unknown fields; a first matching regex cannot certify one size where
 // multiple distinct physical size tokens are stated (for example, a reducer).
 const dimensions=new Set([...row.description.matchAll(/\b(?:DN\s*\d+|\d+(?:\.\d+)?\s*(?:inches|inch|in|mm|cm))\b/gi)].map(m=>m[0].toLowerCase().replace(/\s/g,"")));
 return {category:draft.category??null,size:dimensions.size>1?null:draft.size??null,material:draft.material??null,grade:draft.grade??null,pressureRating:draft.pressureRating??null,schedule:draft.schedule??null,standard:draft.standard??null};
}