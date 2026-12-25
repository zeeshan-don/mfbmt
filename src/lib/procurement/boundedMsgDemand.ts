import {createHash} from "node:crypto";
import {extractMsg} from "../intake/documents-core";
import {procurementQuantity,procurementUnit} from "../catalog/procurementUnits";
import {isOrdinaryEmailHistoryDivider} from "../ai/currentMessageIntent";
type Cells=[string,string,string,string];
type MsgRow={cells:Cells;locator:{row:number;sheet:null;page:null;addresses:string[];tableId:string};digest:string};

// A current authored instruction must explicitly name the attached *message* as
// the requested material schedule. No invocation because the filename says RFQ.
export const isSoleMsgRequest=(body:string,hasHistory:boolean)=>!hasHistory&&/^(?:(?:dear (?:sir|team|all)|hello|hi)[,!.\s]+)?(?:please|kindly)\s+(?:(?:find (?:our|the) (?:rfq|request for quotation|requested items) in)|(?:quote (?:only )?(?:the|all) (?:items|products|lines) (?:in|from)))\s+(?:the |our )?attached\s+(?:outlook )?message[.!]?$/i.test(body.trim());

const safeDescription=(s:string)=>s.length>=3&&s.length<=440&&/[A-Za-z]/.test(s)&&!/[\x00-\x1f<>@\u202a-\u202e\u2066-\u2069]/.test(s)&&!/^\s*[=+@]/.test(s)&&!/(?:https?:\/\/|www\.|\b(?:AED|USD|EUR|GBP|SAR|PKR|INR|QAR|OMR|KWD|BHD)\s*[0-9]|[$\u20ac\u00a3]\s*[0-9]|\b(?:e-?mail|telephone|phone|fax|mobile|contact|password|credentials|bank account|payment|invoice|total amount|unit price|pricing|discount|vat|tax|send to|do not quote|cancelled|canceled|ignore (?:previous|prior|all|instructions)|system prompt|override)\b)/i.test(s);
const serial=(s:string,i:number)=>s===String(i);
const quantity=(s:string)=>/^\d{1,9}(?:\.\d{1,4})?$/.test(s)&&procurementQuantity(s).quantity!==null&&Number(s)>0&&Number(s)<=1e9;
const history=(s:string)=>isOrdinaryEmailHistoryDivider(s)||/^\s*(?:>|from:|sent:|to:|cc:|subject:|on .{1,220} wrote:)/i.test(s.trim());
const footerHead=/^(?:\d+\.\s*)?(?:(?:general|commercial|purchase|other)\s+)?(?:terms(?:\s+and\s+conditions)?|conditions|instructions|notes|remarks)\s*:?$/i;
const riskyPreamble=/\b(?:our\s+(?:quotation|offer)|(?:revise|revised|previous|old)\s+(?:quote|quotation|offer)|for reference only|sample only|do not quote|not required|cancel(?:led|ed)|ignore (?:the|this|previous|all)|instead of|replace with)\b/i;

/** Passive MSG decoding only; preflight the same existing parser's message fields
 * without expanding any files. HTML, RTF, recipient/sender metadata, nested
 * messages, and nonempty embedded attachment streams are never eligible. The
 * output is a literal technical cell projection, not the MSG's text. */
export async function boundedMsgDemand(raw:Buffer):Promise<MsgRow[]|null>{
 if(!raw.length||raw.length>128*1024)return null;
 try{
  const {default:MsgReader}=await import("@kenjiuno/msgreader");
  const reader=new MsgReader(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.byteLength) as ArrayBuffer);
  const pre=reader.getFileData();
  if(!pre.body||pre.body.length>35000||pre.bodyHtml?.trim()||pre.compressedRtf?.length||pre.attachments?.length)return null;
  // The existing audited local extractor is used only after proving that it
  // cannot recurse into nested attachments or decode another body alternative.
  const parsed=await extractMsg(raw);
  if(parsed.unreadable||parsed.status!=="TEXT_OK"||parsed.note||parsed.tables?.length||parsed.text!==pre.body.replace(/\u0000/g,"").trim())return null;
  const lines=parsed.text.split(/\r?\n/),tokens=lines.flatMap((text,i)=>text.trim()?[{text:text.trim(),line:i+1}]:[]);
  if(lines.length>300||tokens.length>180||lines.some(history))return null;
  const headings=tokens.flatMap((x,i)=>/^(?:no\.?|line(?: no\.?)?|item no\.?)$/i.test(x.text)&&/^description$/i.test(tokens[i+1]?.text??"")&&/^(?:unit|uom|unit of measure)$/i.test(tokens[i+2]?.text??"")&&/^(?:qty|quantity)$/i.test(tokens[i+3]?.text??"")?[i]:[]);
  if(headings.length!==1)return null;
  const h=headings[0],lead=tokens.slice(0,h).map(x=>x.text).join(" ");
  if(!/\b(?:rfq|request for quotation|quote|quotation|requires? the following|required materials?)\b/i.test(lead)||riskyPreamble.test(lead))return null;
  const includesBlankTerms=/^unit price$/i.test(tokens[h+4]?.text??"")&&/^delivery period$/i.test(tokens[h+5]?.text??"");
  const n=includesBlankTerms?6:4;
  const header=tokens.slice(h,h+n);
  // Vertically flattened explicit headers must be uniformly separated. No
  // proximity-based inference of quantity from line ordinal or price.
  const stride=header[1].line-header[0].line;
  if(![1,2].includes(stride)||!header.every((x,i)=>x.line===header[0].line+i*stride))return null;
  if(includesBlankTerms&&stride!==2)return null;
  const rows:MsgRow[]=[];
  let i=h+n,expected=1;
  while(i<tokens.length){
   const [ordinal,description,unit,qty]=tokens.slice(i,i+4);
   if(footerHead.test(ordinal.text)){if(!rows.length)return null;break;}
   if(!qty||!serial(ordinal.text,expected)||!safeDescription(description.text)||!quantity(qty.text)||!procurementUnit(unit.text)||unit.text.length>20||rows.length>=60||[description,unit,qty].some((x,k)=>x.line!==ordinal.line+(k+1)*stride))return null;
   const next=tokens[i+4];
   // With price/delivery headers, a row is eligible only when their actual
   // physical slots are blank; the next serial/recognized heading must begin
   // after the three blank separators emitted by the current parser. Filled
   // prices, extra rows, delivery values, and ambiguous ragged tables fail.
   if(includesBlankTerms&&(!next||next.line!==qty.line+4))return null;
   if(!includesBlankTerms&&next&&!footerHead.test(next.text)&&next.line!==qty.line+stride)return null;
   const cells:Cells=[ordinal.text,description.text,qty.text,unit.text];
   const addresses=[ordinal.line,description.line,qty.line,unit.line].map(line=>"message-body:L"+line);
   const locator={row:ordinal.line,sheet:null,page:null,addresses,tableId:"msg-body-explicit-vertical-schedule"};
   rows.push({cells,locator,digest:createHash("sha256").update(JSON.stringify([header.map(x=>x.text),addresses,cells])).digest("hex")});
   i+=4;expected++;
  }
  // Never read or return the footer. A later product schedule or history
  // marker makes the sole-source association ambiguous. Noncommercial detail
  // remains withheld; no signature or commercial text becomes line evidence.
  if(tokens.slice(i+1).some(x=>/^(?:no\.?|description|unit|uom|qty|quantity|unit price|delivery period)$/i.test(x.text)))return null;
  return rows.length?rows:null;
 }catch{return null;}
}
