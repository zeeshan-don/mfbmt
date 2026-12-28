import {createHash} from "node:crypto";
import {Resolver} from "node:dns/promises";
import {simpleParser,type ParsedMail} from "mailparser";
import {dkimVerify} from "mailauth";
import {z} from "zod";
import {readOfficeOptionTable} from "../unattended/sourceOptionsOfficeTable";
import {readDelimitedOfferMatrix} from "./offerDocumentTable";
import {detectDocumentFormat} from "../intake/formats";
import {ordinarySellerQuote,bodySha,type OrdinaryQuoteClaim} from "./firmEvidenceWire";
import {parseOrdinaryQuantity} from "./ordinaryQuantity";
import {readQuoteWideExw,readSingleShipmentDeclaration} from "../unattended/standardFreight";
import {parseJson} from "../json";
import {canonicalCommercialCurrency,commercialQuantityDecimal,commercialPriceDecimal,commercialCalendarDate,ordinaryQuoteColumn,ordinaryQuoteLabel} from "./commercialLiterals";
const sha=(v:Buffer)=>createHash("sha256").update(v).digest("hex");
const pin=z.object({supplierId:z.string().min(1),address:z.string().email(),domain:z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/),from:z.string().datetime(),until:z.string().datetime()}).strict();
export function ordinaryContact(policy:unknown,supplierId:string,address:string,at:Date,now=new Date()){
 const p=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),allowFirmCommercialEvidence:z.literal(true),allowCommercialData:z.literal(true),allowProcurementText:z.literal(true),ordinaryOfferContacts:z.array(pin).max(128)}).safeParse(policy);if(!p.success)return null;
 const found=p.data.ordinaryOfferContacts.filter(x=>x.supplierId===supplierId&&x.address===address&&address.split("@")[1]===x.domain&&Date.parse(x.from)<=at.valueOf()&&Date.parse(x.until)>now.valueOf());return found.length===1?found[0]:null;
}
export async function fetchOriginalMime(provider:"GMAIL"|"MICROSOFT365",id:string,token:string){
 const gmail=provider==="GMAIL",url=gmail?"https://gmail.googleapis.com/gmail/v1/users/me/messages/"+encodeURIComponent(id)+"?format=raw":"https://graph.microsoft.com/v1.0/me/messages/"+encodeURIComponent(id)+"/$value";
 const response=await fetch(url,{headers:{authorization:"Bearer "+token},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(7000)});if(!response.ok||!response.body)return null;
 const reader=response.body.getReader(),chunks:Buffer[]=[];let length=0;
 try{for(;;){const r=await reader.read();if(r.done)break;length+=r.value.length;if(length>720000){await reader.cancel();return null;}chunks.push(Buffer.from(r.value));}}finally{reader.releaseLock();}
 const bytes=Buffer.concat(chunks);if(!gmail)return bytes;
 const j=parseJson<{id?:string;raw?:string}>(bytes.toString(),{});return j.id===id&&typeof j.raw==="string"&&/^[A-Za-z0-9_-]+=*$/.test(j.raw)?Buffer.from(j.raw,"base64url"):null;
}
type Context={org:string;sender:string;recipient:string;subject:string;internetId:string;rfqRef:string;threadRef:string;at:Date;body:string;attachments:{filename:string;buffer:Buffer}[];domain:string};
const norm=(s:string)=>s.replace(/\r\n/g,"\n").trim();
// Validate ordinary provider-signed MIME through the existing verifier. This authenticates a domain message, not a human.
type Envelope=Pick<Context,"sender"|"recipient"|"subject"|"internetId"|"body"|"attachments"|"domain">;
async function alignedEnvelope(bytes:Buffer,c:Envelope,fixtureResolver?:NonNullable<Parameters<typeof dkimVerify>[1]>["resolver"],buyerRich=false,authoredSupplierReply=false){
 if(!bytes.length||bytes.length>512000||c.attachments.length>1||c.domain!==c.sender.split("@")[1]||!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(c.domain))return null;
 try{
 const dns=new Resolver({timeout:1800,tries:1});const v=await dkimVerify(bytes,{strict:true,minBitLength:2048,maxSignatures:5,resolver:async(n,t)=>{
 if(t!=="TXT"||!n.toLowerCase().endsWith("._domainkey."+c.domain))throw Error("Out of scope");
 if(fixtureResolver){if(process.env.NODE_ENV!=="test")throw Error("Unexpected fixture");return fixtureResolver(n,t);}return dns.resolveTxt(n);
 }});
 const mail=await simpleParser(bytes,{skipHtmlToText:true,skipTextToHtml:true,skipImageLinks:true,maxHtmlLengthToParse:512000});
 const heads=mail.headerLines.map(h=>h.key.toLowerCase()),must=["from","to","subject","date","message-id",...["mime-version","content-type","content-transfer-encoding","in-reply-to","references","reply-to"].filter(k=>heads.includes(k))];
 if(must.some(k=>heads.filter(h=>h===k).length!==1)||["sender","cc","bcc","resent-from","resent-to","resent-sender"].some(k=>heads.includes(k))||(!buyerRich&&mail.html)||mail.from?.value.length!==1||mail.from.value[0].address?.toLowerCase()!==c.sender||Array.isArray(mail.to)||mail.to?.value.length!==1||mail.to.value[0].address?.toLowerCase()!==c.recipient||mail.replyTo&&!(mail.replyTo.value.length===1&&mail.replyTo.value[0].address?.toLowerCase()===c.sender)||mail.subject!==c.subject||mail.messageId!==c.internetId||norm(authoredSupplierReply?(await (await import("../email/inboundBody")).parseInboundBody({plain:mail.text,authoredReplyOnly:true})).text:mail.text??"")!==norm(c.body)||mail.attachments.length!==c.attachments.length)return null;
 if(!v.results.some(r=>r.status.result==="pass"&&r.signingDomain?.toLowerCase()===c.domain&&!r.status.testing&&!r.status.warnings?.length&&r.signatureTimeValid!==false&&!r.canonBodyLengthLimited&&r.canonBodyLength===r.canonBodyLengthTotal&&must.every(k=>r.signingHeaders?.keys.toLowerCase().split(/:\s*/).includes(k))))return null;
 return mail;
 }catch{return null}
}
// Only a complete signed two-part presentation of the SAME text is eligible.
// This does not use a browser or interpret links, CSS or arbitrary HTML.
function equivalentBuyerAlternative(bytes:Buffer,mail:ParsedMail,plain:string,html:string){
 const content=mail.headers.get("content-type") as {value?:string;params?:{boundary?:string}}|undefined;
 const boundary=content?.params?.boundary;
 if(content?.value!=="multipart/alternative"||!boundary||!/^[-a-zA-Z0-9_=+.]{1,70}$/.test(boundary)||!plain.trim()||!html.trim()||norm(mail.text??"")!==norm(plain)||typeof mail.html!=="string"||norm(mail.html)!==norm(html))return false;
 const raw=bytes.toString("utf8").replace(/\r\n/g,"\n"),start=raw.indexOf("\n\n");
 if(start<0)return false;
 const parts=raw.slice(start+2).split("\n"),open="--"+boundary,close=open+"--";
 const cuts=parts.flatMap((x,i)=>x===open||x===close?[i]:[]);
 if(cuts.length!==3||parts[cuts[0]]!==open||parts[cuts[1]]!==open||parts[cuts[2]]!==close||parts.slice(0,cuts[0]).join("").trim()||parts.slice(cuts[2]+1).join("").trim())return false;
 for(let i=0;i<2;i++){
  const block=parts.slice(cuts[i]+1,cuts[i+1]),end=block.indexOf("");
  if(end<1||end>2)return false;
  const headers=block.slice(0,end);
  const expected=i===0?"plain":"html";
  if(headers.filter(h=>new RegExp("^Content-Type: text/"+expected+"(?:;\\s*charset=(?:\"(?:utf-8|us-ascii)\"|utf-8|us-ascii))?\\s*$","i").test(h)).length!==1||headers.some(h=>!/^Content-Type: /i.test(h)&&!/^Content-Transfer-Encoding: (?:7bit|8bit|quoted-printable|base64)\s*$/i.test(h))||headers.filter(h=>/^Content-Type:/i.test(h)).length!==1)return false;
 }
 const safeText=(v:string)=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(v)&&!/(?:https?:\/\/|www\.|mailto:)/i.test(v);
 const collapse=(v:string)=>v.replace(/\s+/g," ").trim();
 const entities:Record<string,string>={"&amp;":"&","&lt;":"<","&gt;":">","&quot;":"\"","&#39;":"'","&apos;":"'","&nbsp;":" "};
 let visible="",pos=0;const stack:string[]=[];
 for(const token of html.matchAll(/<[^<>]*>|[^<]+/g)){
  if(token.index!==pos)return false;pos+=token[0].length;
  const rawToken=token[0];
  if(rawToken.startsWith("<")){
   const tag=/^<(\/?)(html|body|div|p|span|br|b|strong|i|em|u)(\s+dir=(?:"(?:ltr|auto)"|'(?:ltr|auto)'|(?:ltr|auto)))?\s*(\/?)>$/i.exec(rawToken);
   if(!tag)return false;
   const name=tag[2].toLowerCase(),block=["html","body","div","p","br"].includes(name);
   if(tag[3]&&(!block||name==="br"||tag[1]))return false;
   if(name==="br"){if(tag[1])return false;visible+=" ";continue;}
   if(tag[4])return false;
   if(tag[1]){if(stack.pop()!==name)return false;}else stack.push(name);
   if(block)visible+=" ";
  }else{
   if(rawToken.includes(">")||/&(?!(?:amp|lt|gt|quot|apos|nbsp|#39);)/.test(rawToken))return false;
   visible+=rawToken.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g,e=>entities[e]);
  }
 }
 return pos===html.length&&stack.length===0&&safeText(plain)&&safeText(visible)&&collapse(plain)===collapse(visible);
}
export async function verifyBuyerDomainMail(bytes:Buffer,c:Envelope&{observedInReplyTo?:string|null;rawPlainBody?:string|null;bodyHtml?:string|null}){
 if(c.attachments.length>1)return null;
 const rich=!!c.bodyHtml;
 if(rich&&c.attachments.length)return null;
 if(rich&&!c.rawPlainBody)return null;
 const m=await alignedEnvelope(bytes,c,undefined,rich);
 if(!m||(c.observedInReplyTo&&m.inReplyTo!==c.observedInReplyTo))return null;
 if(rich&&!equivalentBuyerAlternative(bytes,m,c.rawPlainBody!,c.bodyHtml!))return null;
 if(m.attachments.length){const f=m.attachments[0],src=c.attachments[0];if(!src||f.filename!==src.filename||!f.content.length||f.content.length>131072||!f.content.equals(src.buffer))return null;}
 return sha(bytes);
}
/** A new buyer request is not an acceptance, a supplier quote, or authorization
 * to contact an arbitrary reply-to. Bind the exact direct authored signed MIME
 * and every retained original. Rich alternatives are restricted to the same
 * inert, attachment-free plain+HTML interpretation used for buyer replies. */
export async function verifyBuyerRequestDomainMail(bytes:Buffer,c:Envelope&{observedInReplyTo?:string|null;rawPlainBody?:string|null;bodyHtml?:string|null;attachments:Array<{filename:string;buffer:Buffer;mimeType?:string}>},fixtureResolver?:NonNullable<Parameters<typeof dkimVerify>[1]>["resolver"]){
 if(c.observedInReplyTo||/^\s*(?:re|fw|fwd)\s*:/i.test(c.subject)||c.attachments.length>1)return null;
 const rich=!!c.bodyHtml;if(rich&&(!c.rawPlainBody||c.attachments.length))return null;
 const m=await alignedEnvelope(bytes,c,fixtureResolver,rich);if(!m||m.inReplyTo||m.references||m.headerLines.some(h=>/^(?:resent-|in-reply-to$|references$)/i.test(h.key)))return null;
 if(rich&&!equivalentBuyerAlternative(bytes,m,c.rawPlainBody!,c.bodyHtml!))return null;
 if(m.attachments.length){const f=m.attachments[0],src=c.attachments[0];if(!src||typeof f.filename!=="string"||f.filename!==src.filename||!f.content.length||f.content.length>131072||!f.content.equals(src.buffer)||(src.mimeType&&src.mimeType.toLowerCase()!==f.contentType.toLowerCase()))return null;}
 return sha(bytes);
}
/** A prequotation buyer clarification is an authenticated authored reply, not a
 * new request. The sync layer has already verified the exact provider thread;
 * this independently checks its signed parent or signed subject token. */
export async function verifyBuyerClarificationDomainMail(bytes:Buffer,c:Envelope&{parent?:string|null;token:string}){
 if(c.attachments.length||!c.parent&&!c.subject.toLowerCase().includes("[argus-clarify:"+c.token.toLowerCase()+"]"))return null;
 const m=await alignedEnvelope(bytes,c);
 if(!m)return null;
 // Direct-parent matching is valid only when the observed parent is an exact
 // signed Internet-Message-ID; provider-native IDs are never synthesized.
 if(c.parent&&m.inReplyTo===c.parent)return sha(bytes);
 if(c.subject.toLowerCase().includes("[argus-clarify:"+c.token.toLowerCase()+"]"))return sha(bytes);
 return null;
}
/** A PO acknowledgement additionally requires the signed RFC parent itself.
 * A provider-native message ID is never treated as an Internet Message-ID. */
export async function verifySupplierAcknowledgementDomainMail(bytes:Buffer,c:Envelope&{parent:string}){
 if(c.attachments.length)return null;
 const m=await alignedEnvelope(bytes,c);
 return m&&m.headerLines.filter(h=>h.key.toLowerCase()==="in-reply-to").length===1&&m.inReplyTo===c.parent?sha(bytes):null;
}
export async function verifyOrdinaryMail(bytes:Buffer,c:Context,fixtureResolver?:NonNullable<Parameters<typeof dkimVerify>[1]>["resolver"]){
 if(!c.subject.includes("[ARGUS-RFQ:"+c.threadRef+"]"))return null;
 try{const mail=await alignedEnvelope(bytes,c,fixtureResolver,false,true);if(!mail)return null;
 let pdf:string[][]|undefined;
 if(mail.attachments.length){const f=mail.attachments[0];const fmt=f.contentType==="application/pdf"?"PDF":f.contentType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"?"XLSX":f.contentType==="text/csv"?"CSV":f.contentType==="text/tab-separated-values"?"TSV":null;
  if(!fmt||f.content.length>131072||!f.filename||f.filename!==c.attachments[0].filename||!f.content.equals(c.attachments[0].buffer))return null;
  const detected=detectDocumentFormat(f.content,f.filename);
  if(detected.format!==fmt||detected.extensionMismatch||detected.encrypted)return null;
  if(fmt==="CSV"||fmt==="TSV"){const matrix=readDelimitedOfferMatrix(f.content,fmt);if(!matrix)return null;pdf=matrix;}else{const read=await readOfficeOptionTable(f.content,fmt);if(!read.ok)return null;pdf=read.matrix;}
 }
 const rawDigest=sha(bytes),claim=parseOrdinaryQuote(c,pdf,rawDigest);
 return claim?{kind:"ORDINARY_DOMAIN_MAIL_V1" as const,domain:c.domain,rawDigest,attachmentDigest:mail.attachments.length?sha(mail.attachments[0].content):null,claim}:null;
 }catch{return null;}
}
type TermsContext=Pick<Context,"org"|"sender"|"rfqRef"|"threadRef"|"at"|"body">;
// No inference from omissions. Recognize ordinary explicit terms and a complete offer table;
// extra clauses, alternate units, duplicates, qualified freight or unsupported layouts stay proposals.
// Gmail and other clients hard-wrap long plain-text lines (about 78 characters). A wrap inside the
// pipe table splits one logical header or data row across physical lines, sometimes mid-cell and
// sometimes beside a "|" delimiter. Rejoin only those continuations, and only while the current
// logical row still has fewer than the 13 required columns. Every existing firm-offer check below
// (labels, exact header names, exact column counts, terms, validity) still runs on the rejoined rows.
// Prose, greetings, signatures, totals and quoted history are never absorbed as continuations.
const ORDINARY_COLUMNS=13;
const pipeCells=(s:string)=>{const t=s.trim();return t.split("|").length-(t.endsWith("|")?1:0);};
const quotedHistory=/^(?:>|on\s.+\swrote:\s*$|-{2,}\s*(?:original|forwarded)\s+message\s*-{2,}$)/i;
const labelLine=(line:string)=>{const m=/^([^:]{2,60})\s*:/.exec(line);return !!m&&!!ordinaryQuoteLabel(m[1]);};
export type OrdinaryTableRow={text:string;start:number};
function exactOrdinaryTableRows(body:string):{labels:string[];rows:OrdinaryTableRow[];delimiter:"|"|"\t"}|null{
 const physical=norm(body).split("\n"),labels:string[]=[],rows:OrdinaryTableRow[]=[];let open:{parts:string[];start:number}|null=null,table=false,delimiter:"|"|"\t"="|";
 const joined=(o:{parts:string[]})=>o.parts.map(s=>s.trim()).join(" ");
 for(let i=0;i<physical.length;i++){
  const line=physical[i].trim();if(!line)continue;
  if(quotedHistory.test(line))return null;
  if(!table&&/^(?:dear (?:sir|madam|team|customer|sir\/madam)|hello|good (?:morning|afternoon|evening))[,!.]?$/i.test(line))continue;
  if(table&&/^(?:kind regards|best regards|regards|thank you|thanks)[,.!]?$/i.test(line)&&physical.slice(i+1).every(x=>!x.trim()))break;
  const pipes=line.includes("|");
  if(!table){
   if(pipes||line.includes("\t")){table=true;delimiter=pipes?"|":"\t";if(delimiter==="\t"&&line.split("\t").length!==ORDINARY_COLUMNS)return null;if(delimiter==="|"&&pipeCells(line)<ORDINARY_COLUMNS)open={parts:[line],start:i+1};else rows.push({text:line,start:i+1});continue;}
   labels.push(line);continue;
  }
  // An exact tab-delimited header establishes tab-separated columns for the
  // entire table; technical descriptions may themselves contain literal pipes.
  // Do not infer tab-wraps or switch delimiters within a packet.
  if(delimiter==="\t"){if(line.split("\t").length!==ORDINARY_COLUMNS)return null;rows.push({text:line,start:i+1});continue;}
  if(open){
   // A continuation never begins a new numbered row and never carries a label.
   if(/^\d{1,9}\s*\|/.test(line)||labelLine(line))return null;
   // The fragment being continued must itself look hard-wrapped: it is long, or the break sits beside a delimiter.
   const prev=open.parts.at(-1)!.trim();
   if(prev.length<60&&!prev.endsWith("|")&&!line.startsWith("|"))return null;
   open.parts.push(line);
   const j=joined(open),n=pipeCells(j);if(n>ORDINARY_COLUMNS)return null;
   if(n===ORDINARY_COLUMNS){rows.push({text:j,start:open.start});open=null;}
   continue;
  }
  if(pipes&&pipeCells(line)<ORDINARY_COLUMNS){
   if(!/^\d{1,9}\s*\|/.test(line))return null;
   open={parts:[line],start:i+1};continue;
  }
  rows.push({text:line,start:i+1});
 }
 if(open)return null;
 return {labels,rows,delimiter};
}
// A shorter complete native table is allowed only where the optional seller
// SKU and/or redundant specification column is absent. Every other column,
// including explicit deviations, remains mandatory. A complete unwrapped
// physical row is required for this variable-width format.
const requiredOfferColumns=["line","description","qty","unit","available qty","moq","pack size","unit price","currency","lead time (days)","deviations"];
function validOfferColumns(cols:string[]){
 return cols.length>=requiredOfferColumns.length&&cols.length<=13&&new Set(cols).size===cols.length&&requiredOfferColumns.every(n=>cols.includes(n))&&cols.every(n=>requiredOfferColumns.includes(n)||n==="sku"||n==="specification");
}
export function ordinaryTableRows(body:string):{labels:string[];rows:OrdinaryTableRow[];delimiter:"|"|"\t"}|null{
 const exact=exactOrdinaryTableRows(body);if(exact)return exact;
 const physical=norm(body).split("\n"),labels:string[]=[],rows:OrdinaryTableRow[]=[];
 let delimiter:"|"|"\t"="|",width=0;
 for(const [i,value] of physical.entries()){
  const line=value.trim();if(!line)continue;
  if(quotedHistory.test(line))return null;
  if(!width){
   if(/^(?:dear (?:sir|madam|team|customer|sir\/madam)|hello|good (?:morning|afternoon|evening))[,!.]?$/i.test(line))continue;
   if(!line.includes("|")&&!line.includes("\t")){labels.push(line);continue;}
   delimiter=line.includes("\t")?"\t":"|";
   const header=line.split(delimiter).map(ordinaryQuoteColumn);
   if(!validOfferColumns(header)||header.length===ORDINARY_COLUMNS)return null;
   width=header.length;
  }else if(/^(?:kind regards|best regards|regards|thank you|thanks)[,.!]?$/i.test(line)&&physical.slice(i+1).every(x=>!x.trim()))break;
  if(line.split(delimiter).length!==width)return null;
  rows.push({text:line,start:i+1});
 }
 return width&&rows.length>=2?{labels,rows,delimiter}:null;
}
// Physical 1-based start line of each data row (header excluded), matching rejoined logical rows.
export function ordinaryDataRowStarts(body:string):number[]{const t=ordinaryTableRows(body);return t?t.rows.slice(1).map(r=>r.start):[];}
export function parseOrdinaryQuote(c:TermsContext,pdf:string[][]|undefined,rawDigest:string){
 const values=new Map<string,string>(),table:string[][]=[];
 let lines:string[];
 if(pdf){lines=norm(c.body).split("\n").map(s=>s.trim()).filter(Boolean);}
 else{const t=ordinaryTableRows(c.body);if(!t)return null;lines=t.labels;for(const r of t.rows)table.push(r.text.split(t.delimiter).map(s=>s.trim()));}
 for(const line of lines){if(pdf&&/[|\t]/.test(line))return null;
 const m=/^([^:]{2,60})\s*:\s*(.{1,140})$/i.exec(line);
  if(!m)return null;const k=ordinaryQuoteLabel(m[1]);if(!k||values.has(k))return null;values.set(k,m[2]);}
 const m=pdf??table;if(m.length<2||m.length>51)return null;
 const cols=m[0].map(ordinaryQuoteColumn);
 if(!validOfferColumns(cols))return null;
 const tax=/^(?:0(?:\.0+)?\s*%|explicitly zero)$/i.test(values.get("tax")??"")?"EXPLICITLY_ZERO":/^(?:included in unit price|included in the unit price|vat included in unit price|vat included in the unit price)$/i.test(values.get("tax")??"")?"INCLUDED_IN_UNIT_PRICE":null;
 if(!tax||!/^included in (?:the )?unit price$/i.test(values.get("duty")??"")||!/^calendar days from (?:the )?receipt of (?:po|purchase order)$/i.test(values.get("lead time basis")??""))return null;
 const included=/^included in (?:the )?unit price$/i.test(values.get("freight")??"");
 const exw=included?null:ordinaryExwTerms(values);
 if(included?values.size!==9:values.size!==13||!exw)return null;
 const until=commercialCalendarDate(values.get("valid until")??"");if(!until)return null;
 const expiry=Date.parse(until+"T00:00:00Z");if(!Number.isFinite(expiry)||new Date(expiry).toISOString().slice(0,10)!==until||expiry<=Math.max(Date.now(),c.at.valueOf())||expiry-c.at.valueOf()>366*86400000)return null;
 const iat=Math.floor(c.at.valueOf()/1000),n=(s:string)=>/^\d{1,9}$/.test(s)?Number(s):NaN;
 const rows=m.slice(1).map(r=>{const x=(s:string)=>r[cols.indexOf(s)]??"",qty=(field:string)=>{const v=commercialQuantityDecimal(x(field),x("unit"));return v===null?null:parseOrdinaryQuantity(v,x("unit"));};return r.length!==cols.length?null:{lineNo:n(x("line")),wording:x("description"),sellerSku:x("sku")||null,canonicalDescription:x("specification")||x("description"),unit:x("unit"),quantity:qty("qty"),available:qty("available qty"),moq:qty("moq"),pack:qty("pack size"),unitPrice:commercialPriceDecimal(x("unit price")),currency:canonicalCommercialCurrency(x("currency")),leadDays:n(x("lead time (days)").replace(/\s+calendar days?$/i,"").replace(/\s+days?$/i,"")),deviations:/^(none|no deviations?|as requested|nil)$/i.test(x("deviations"))?"NONE":null};});
 if(rows.some(x=>!x)||new Set(rows.map(x=>x?.lineNo)).size!==rows.length)return null;
 const result=ordinarySellerQuote.safeParse({iss:"provider-domain-mail",sub:c.sender,aud:"argus-procurement:"+c.org,jti:rawDigest,iat,nbf:iat,exp:expiry/1000,version:exw?2:1,sellerAddress:c.sender,rfqRef:c.rfqRef,threadRef:c.threadRef,quoteNumber:values.get("quotation"),revision:n(values.get("revision")??""),leadBasis:"CALENDAR_DAYS_FROM_RECEIPT_OF_PO",bodySha256:bodySha(c.body),destination:values.get("deliver to"),paymentTerms:values.get("payment terms"),freight:exw?"SEPARATE_PER_SHIPMENT":"INCLUDED_IN_UNIT_PRICE",duty:"INCLUDED_IN_UNIT_PRICE",tax,completeDeliveredBasis:!exw,...(exw?{freightTerms:exw}:{}),lines:rows});return result.success?result.data:null;
}

// The scope clause is explicit so the optimizer may compare subsets without
// pretending a full-order-only quotation guarantees the same partial freight.
// Unknown duties, alternative freight/shipments/fees and miscellaneous clauses
// are not accepted as commercial authority. The original literal statements
// feed the deterministic standard-freight calculator without a model inference.
const subsetScope="Applies to any subset of the quoted lines at their quoted quantities";
function ordinaryExwTerms(values:Map<string,string>){
 const basis="Price basis: "+(values.get("price basis")??""),shipmentDeclaration=values.get("shipment")??"",scope=values.get("freight scope")??"";
 const fee=values.get("freight")??"",parts=/^(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD) ((?:0|[1-9]\d{0,8})(?:\.\d{1,2})?) per shipment$/.exec(fee);
 if(!parts||Number(parts[2])<=0||readQuoteWideExw(basis)!==basis||readSingleShipmentDeclaration(shipmentDeclaration)!==shipmentDeclaration||scope!==subsetScope||values.get("freight payable to")!=="supplier")return null;
 return {amount:parts[2],currency:parts[1],basis,statement:"Freight: "+fee,shipmentDeclaration,scope,payee:"supplier" as const};
}
export function ordinaryExwFreightEvidence(q:OrdinaryQuoteClaim){
 if(q.version!==2)return null;
 const f=q.freightTerms,v=ordinaryExwTerms(new Map([["price basis",f.basis.replace(/^Price basis: /,"")],["shipment",f.shipmentDeclaration],["freight scope",f.scope],["freight",f.statement.replace(/^Freight: /,"")],["freight payable to",f.payee]]));
 if(!v||JSON.stringify(v)!==JSON.stringify(f))return null;
 return {quoteWideExw:f.basis,quoteWideSingleShipment:f.shipmentDeclaration,standardCharges:[{kind:"STANDARD_FREIGHT",coverage:"NOT_PROVEN_INCLUDED",sourceRef:"Reply body standard shipment terms",statement:f.statement}]};
}
