import type {PlaintextDemandTable,PlaintextTableRow} from "./responsesPlaintextTable";
import {procurementQuantity,procurementUnit,procurementTableUnit} from "../catalog/procurementUnits";
import {verifyBodySchedule} from "../intake/bodyScheduleProof";
import {ambiguousTextOrderQuantityCell} from "../intake/orderQuantityNotation";
import {authoredBoltDescriptionConflict,indexedBodyNoteConflicts} from "../intake/indexedBodyNoteConflicts";

const normalize=(s:string)=>s.trim().replace(/\s+/g," ");
const empty=():PlaintextDemandTable=>({scope:"none",rows:[],claimedLines:[],unresolved:[],ownerByLine:[]});
type Span=PlaintextTableRow["quantitySpan"];
type Field={text:string;span:Span};
type Schema={kind:"part-block"|"fixed-code"|"spaced-cost"|"separate-specs"|"simple";labels:RegExp[];stride:number};
const named=(s:string)=>new RegExp("^(?:"+s+")$","i");
// Explicit, ordered column names are the authority. Numeric fields are never
// selected by proximity, and business identifiers/cost columns are not products.
const schemas:Schema[]=[
 {kind:"simple",stride:1,labels:[named("description|item description|product description|material description"),named("qty|quantity|order quantity|requested quantity"),named("unit|units|uom|unit of measure")]},
 {kind:"part-block",stride:1,labels:[named("manufacturer|make"),named("part number|part no\\.?|manufacturer part number"),named("description|item description|product description"),named("qty|quantity|order quantity")]},
 {kind:"fixed-code",stride:1,labels:[named("pr|purchase requisition|pr no\\.?|line|line no\\.?|line number"),named("code|item code|material code"),named("details|description|item description"),named("additional details|additional description|technical details"),named("qty|quantity|order quantity"),named("unit|uom|unit of measure"),named("plant|plant code|location|site")]},
 {kind:"separate-specs",stride:1,labels:[named("pr no\\.?|purchase requisition number"),named("pr line item|purchase requisition line item"),named("bpn|buyer part number"),named("qty|quantity"),named("oum|uom|unit of measure"),named("descp|description|short description")]},
 {kind:"spaced-cost",stride:2,labels:[named("line|line no\\.?|line number"),named("item|item no\\.?|item number"),named("description|item description|product description"),named("order unit|unit of measure|uom"),named("order qty|order quantity"),named("unit cost|unit price"),named("line cost|line total")]}
];
const request=/\b(?:please|kindly)\b[^\r\n]{0,120}\b(?:quote|quotation|price|offer|provide|submit|send|supply)\b|\b(?:request\s+for\s+quotation|request\s+to\s+quote|rfq)\b/i;
const history=/^(?:\s*>|\s*(?:from|sent|to|cc|subject)\s*:|\s*[-_]{2,}\s*(?:original|forwarded)\s+message|\s*(?:original|forwarded|previous)\s+message\s*:|\s*on\s+.+\s+wrote:)/i;
const quoteReply=/\b(?:(?:our|attached|previous|earlier)\s+(?:quotation|offer)|find\s+attached\b[^\r\n]{0,60}\bquotation|(?:revise|revised|revision)\b[^\r\n]{0,60}\b(?:quotation|offer)|(?:reminder|follow[ -]?up)\b[^\r\n]{0,60}\b(?:quotation|offer|enquiry))\b/i;
const untrusted=/@|https?:\/\/|www\.|\b(?:ignore|override|password|credentials|payment\s+instructions|send\s+to|change\s+recipient|do\s+not\s+quote|not\s+required|cancel(?:led|ed)?|instead\s+of|replace\s+with|previous\s+quote)\b/i;
const administrative=/\b(?:payment|invoice|bank\s+account|bank\s+details|shipping\s+address|delivery\s+address|terms\s+and\s+conditions|price|pricing|discount|vat|tax|total\s+amount|quotation\s+ref(?:erence)?|rfq\s+ref(?:erence)?|purchase\s+order\s+no|recipient|contact\s+details)\b/i;
const signature=/^(?:(?:(?:thanks|thank\s+you)\s*(?:&|and)\s+)?(?:kind|best|warm)\s+|(?:thanks|thank\s+you)\s*(?:&|and)\s+)?regards[,.!]?\s*$|^(?:sincerely|thank you|thanks)[,.!]?\s*$/i;
const footer=/^(?:please|kindly)\b[^\r\n]{0,140}:\s*$/i;
const qtyText=/^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2}|0)(?:\.\d{1,4})?$/;
const idField=/^[\p{L}\p{N}][\p{L}\p{N} ./_+()-]{0,75}$/u;
const money=/^(?:[\d,.]+(?:\s+[A-Z]{3})?)?$/i;
const qualifier=/^additional\s+description\s*[-:\u2013\u2014]\s*\S/i;
const cleanProduct=(s:string)=>s.length>0&&s.length<=600&&/[\p{L}]/u.test(s)&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)&&!history.test(s)&&!untrusted.test(s)&&!administrative.test(s)&&!/\b(?:ordered?|requested|total)?\s*(?:qty|quantity)\s*:/i.test(s);
function qValid(s:string){const q=procurementQuantity(s);return qtyText.test(s)&&q.quantity!==null&&q.quantity<=1e9&&q.unit===null;}
function field(lines:string[],i:number):Field{
 const text=lines[i]?.trim()??"",from=(lines[i]?.length??0)-(lines[i]?.trimStart().length??0);
 return {text,span:{sourceLine:i+1,from,to:from+text.length}};
}
function pair(lines:string[],i:number):{quantity:Field;unit:Field}|null{
 const f=field(lines,i),m=/^((?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2}|0)(?:\.\d{1,4})?)\s+([\p{L}\p{N}. ]{1,24})$/u.exec(f.text);
 if(!m||!qValid(m[1]))return null;
 const from=f.span.from,unitFrom=from+f.text.lastIndexOf(m[2]);
 return {quantity:{text:m[1],span:{sourceLine:i+1,from,to:from+m[1].length}},unit:{text:m[2],span:{sourceLine:i+1,from:unitFrom,to:unitFrom+m[2].length}}};
}
export function parseVerticalDemandTable(body:string,options?:{hasQuotedHistory?:boolean}):PlaintextDemandTable{
 const lines=body.split(/\r?\n/),clean=lines.map(normalize);
 const headers=schemas.flatMap(schema=>clean.flatMap((_,i)=>schema.labels.every((re,j)=>re.test(clean[i+j*schema.stride]??"")&&(!j||schema.stride===1||!clean[i+j*schema.stride-1]))?[{schema,index:i}]:[]));
 if(!headers.length)return empty();
 const first=headers[0],headerEnd=first.index+(first.schema.labels.length-1)*first.schema.stride;
 const claimed=new Set<number>();const owners:PlaintextDemandTable["ownerByLine"]=[],rows:PlaintextTableRow[]=[],unresolved:number[]=[];
 const claim=(start:number,end:number)=>{for(let k=start;k<=end;k++)claimed.add(k+1);};
 const ambiguous=():PlaintextDemandTable=>({scope:"ambiguous",rows:[],claimedLines:[...new Set([...claimed,...lines.map((_,i)=>i+1).filter(i=>i>first.index)])].sort((a,b)=>a-b),unresolved:[...new Set([first.index+1,...unresolved,...rows.map(r=>r.sourceLine)])].sort((a,b)=>a-b),ownerByLine:[]});
 if(headers.length!==1||body.length>120000||lines.length>2000||options?.hasQuotedHistory||clean.some(s=>history.test(s)))return ambiguous();
 const preamble=clean.slice(0,first.index);
 if(!preamble.some(s=>request.test(s))||preamble.some(s=>untrusted.test(s)||quoteReply.test(s)))return ambiguous();

 claim(first.index,headerEnd);
 let cur=headerEnd+1;
 while(cur<lines.length&&!clean[cur])cur++;
 function add(start:number,end:number,description:string,quantity:Field,unit:Field,identityFields?:PlaintextTableRow["identityFields"],literalCoreAlternatives?:string[],extraLines:number[]=[]):boolean{
  const sourceLine=start+1;
  claim(start,end);
  if(!cleanProduct(description)||!qValid(quantity.text)||rows.length+unresolved.length>=80)return false;
  const sourceLines=[...new Set([...Array.from({length:end-start+1},(_,i)=>start+i+1),...extraLines.map(i=>i+1)])].sort((a,b)=>a-b);
  for(const i of extraLines)claim(i,i);
  const unitUnresolved=!procurementTableUnit(unit.text);
  // A bounded literal code in an independently positioned dedicated UOM column
  // is retained as unknown, not normalized. Inline/ambiguous tokens or
  // commercial currencies/headers still cannot establish an order unit.
  if(unitUnresolved&&!(first.schema.kind!=="part-block"&&unit.span.sourceLine!==quantity.span.sourceLine&&/^[A-Z][A-Z0-9./-]{1,11}$/.test(unit.text)&&!signature.test(unit.text)&&!footer.test(unit.text)&&!history.test(unit.text)&&!untrusted.test(unit.text)&&!administrative.test(unit.text)&&!/^(?:AED|USD|EUR|GBP|INR|SAR|OMR|QAR|BHD|KWD|CNY|JPY|MOQ|RFQ|PRICE|QTY|UNIT|TOTAL|TAX|VAT|UNKNOWN|MISSING|NONE|NULL|UNSET|PLEASE|REGARDS|DELIVERY|THANKS|TBD|TBC)$/i.test(unit.text))){unresolved.push(sourceLine);for(const n of sourceLines)owners.push({sourceLine:n,owner:sourceLine});return true;}
  rows.push({sourceLine,headerLine:first.index+1,quantitySpan:quantity.span,unitSpan:unit.span,description:normalize(description),quantityText:quantity.text,unitText:unit.text,sourceLines,rawText:sourceLines.map(n=>lines[n-1]).join("\n"),...(unitUnresolved?{unitUnresolved:true as const}:{}),...(ambiguousTextOrderQuantityCell(quantity.text)?{quantityAmbiguous:true as const}:{}),...(identityFields&&literalCoreAlternatives?{identityFields,literalCoreAlternatives}:{} )});
  for(const n of sourceLines)owners.push({sourceLine:n,owner:sourceLine});
  return true;
 }
 function retainFixedColumns(start:number,end:number){
  const saved=rows.at(-1);if(saved?.sourceLine!==start+1)return;
  const positions=[[start],[start+1],[start+2],Array.from({length:end-start-5},(_,j)=>start+3+j),[end-2],[end-1],[end]];
  if(positions[3].length<1)return;
  saved.originalColumns=positions.map((ns,j)=>({label:lines[first.index+j].trim(),text:ns.map(n=>lines[n].trim()).join(" "),sourceLines:ns.map(n=>n+1)}));
  saved.orderDescription=lines[start+2].trim();saved.technicalNote=positions[3].map(n=>lines[n].trim()).join("\n");
  const conflicts=[...indexedBodyNoteConflicts(saved.orderDescription,saved.technicalNote),...authoredBoltDescriptionConflict(saved.orderDescription)];
  if(conflicts.length)saved.technicalConflicts=[...new Map(conflicts.map(v=>[v.field,v])).values()];
 }
 if(first.schema.kind==="part-block"){
  while(cur<lines.length){
   if(signature.test(clean[cur])||footer.test(clean[cur]))break;
   const start=cur;while(cur<lines.length&&clean[cur])cur++;
   const end=cur-1;
   if(end-start<3||end-start>12||!idField.test(clean[start])||!idField.test(clean[start+1]))return ambiguous();
   const order=pair(lines,end);if(!order)return ambiguous();
   const desc=normalize(clean.slice(start,end).join(" "));
   const maker=field(lines,start),part=field(lines,start+1),core=normalize(clean.slice(start+2,end).join(" "));
   if(!cleanProduct(core)||!add(start,end,desc,order.quantity,order.unit,[{label:"manufacturer",...maker.span,text:maker.text},{label:"partNumber",...part.span,text:part.text}],[core]))return ambiguous();
   while(cur<lines.length&&!clean[cur])cur++;
  }
 }else if(first.schema.kind==="simple"){
  // Literal three-column schedule: duplicate product names are separate order rows;
  // missing cells, unfamiliar columns and partial records never resynchronize.
  while(cur<lines.length){
   if(signature.test(clean[cur])||footer.test(clean[cur]))break;
   const start=cur,end=start+2;
   if(end>=lines.length||!cleanProduct(clean[start])||!qValid(clean[start+1])||!clean[start+2]||!add(start,end,clean[start],field(lines,start+1),field(lines,start+2)))return ambiguous();
   cur=end+1;while(cur<lines.length&&!clean[cur])cur++;
  }
 }else if(first.schema.kind==="fixed-code"){
  // Reuse the complete original column verifier for a strictly anchored wrapped
  // note. It is a pure deterministic verifier, not the old procurement pipeline.
  // Reconstruct physical qty/UOM spans from the exact verified row endings; no
  // partial proof and no second layout is accepted.
  const verified=verifyBodySchedule(body);
  if(verified.kind==="verified"&&verified.recoveredWrappedDetails===true&&!verified.unresolvedContext&&verified.table.id==="email-body:columns:1"&&verified.table.header.length===7&&verified.table.rows.length===verified.spans.length&&verified.table.rows.length<=80){
   for(const [j,r] of verified.table.rows.entries()){
    const span=verified.spans[j],start=span.from-1,end=span.to-1;
    if(start!==cur||r.rowNumber!==start+1||end-start<6||end-start>7||r.cells.length!==7)return ambiguous();
    const qty=field(lines,end-2),unit=field(lines,end-1),physical=[clean[start],clean[start+1],clean[start+2],normalize(clean.slice(start+3,end-2).join(" ")),normalize(qty.text),normalize(unit.text),clean[end]];
    if(r.cells.some((v,i)=>normalize(v)!==physical[i])||!idField.test(physical[0])||!idField.test(physical[1])||!idField.test(physical[6])||!cleanProduct(physical[2]))return ambiguous();
    const desc=normalize([physical[1],physical[2],physical[3]].filter(Boolean).join(" "));
    if(!add(start,end,desc,qty,unit))return ambiguous();
    retainFixedColumns(start,end);
    cur=end+1;while(cur<lines.length&&!clean[cur])cur++;
   }
  }else
  // Fixed physical cells retain blank Additional Details. These are not compressed.
  // Repeated headers/partial rows are an error, not a new inferred layout.
  while(cur<lines.length){
   if(signature.test(clean[cur])||footer.test(clean[cur]))break;
   const start=cur,end=start+6;
   if(end>=lines.length||!idField.test(clean[start])||!idField.test(clean[start+1])||!idField.test(clean[end])||!cleanProduct(clean[start+2]))return ambiguous();
   if(clean[start+3]&&!cleanProduct(clean[start+2]+" "+clean[start+3]))return ambiguous();
   const desc=normalize([clean[start+1],clean[start+2],clean[start+3]].filter(Boolean).join(" "));
   if(!add(start,end,desc,field(lines,start+4),field(lines,start+5)))return ambiguous();
   retainFixedColumns(start,end);
   cur=end+1;
   while(cur<lines.length&&!clean[cur])cur++;
  }
 }else if(first.schema.kind==="separate-specs"){
  // Explicit PR/BPN ordered table plus separate labelled dimension/class specification blocks.
  // Match a complete literal tuple (noun, type, inch size, class), never order or proximity.
  // No dimension arithmetic, pressure approximation, synonym lookup or product-specific names.
  const orderKey=(s:string)=>{const m=/^([A-Za-z ]+),\s*([A-Za-z]+),\s*([\d /]+)\s*IN,\s*#([\d/]+)~$/i.exec(s);return m?[normalize(m[1]).toLowerCase(),m[2].toLowerCase(),normalize(m[3]),m[4]].join("\u001f"):null;};
  const specKey=(s:string)=>{const m=/^([\d /]+)"\s*#([\d/]+)\s+([A-Za-z]+)\s+([A-Za-z ]+)$/i.exec(s);return m?{key:[normalize(m[4]).toLowerCase(),m[3].toLowerCase(),normalize(m[1]),m[2]].join("\u001f"),size:normalize(m[1]),rating:m[2]}:null;};
  const orders:{start:number;end:number;key:string;part:string;desc:string;qty:Field;unit:Field}[]=[];
  const specs=new Map<string,{lines:number[];text:string}>();
  while(cur<lines.length&&!specKey(clean[cur])){
   const start=cur,end=start+5,key=orderKey(clean[end]??"");
   if(end>=lines.length||!key||orders.length>=80||!/^\d{1,24}$/.test(clean[start])||!/^\d{1,12}$/.test(clean[start+1])||!idField.test(clean[start+2])||!qValid(clean[start+3])||!procurementTableUnit(clean[start+4])||orders.some(o=>o.key===key))return ambiguous();
   if(!cleanProduct(clean[end]))return ambiguous();
   orders.push({start,end,key,part:clean[start+2],desc:clean[end],qty:field(lines,start+3),unit:field(lines,start+4)});
   claim(start,end);cur=end+1;while(cur<lines.length&&!clean[cur])cur++;
  }
  if(!orders.length)return ambiguous();
  while(cur<lines.length&&!signature.test(clean[cur])){
   const start=cur,k=specKey(clean[cur]);if(!k||specs.has(k.key)||specs.size>=80)return ambiguous();
   const pos=[cur];cur++;while(cur<lines.length&&!clean[cur])cur++;
   const sizeClass=/^NPS\s*\/\s*Class:\s*([\d /]+)"\s*(?:\([^)]*\))?\s*,\s*Class\s+([\d/]+)\b/i.exec(clean[cur]??"");
   if(!sizeClass||normalize(sizeClass[1])!==k.size||sizeClass[2]!==k.rating)return ambiguous();
   pos.push(cur);cur++;while(cur<lines.length&&!clean[cur])cur++;
   if(!/^Ring\s+Diameters\s*:\s*\S/i.test(clean[cur]??""))return ambiguous();
   pos.push(cur);cur++;while(cur<lines.length&&!clean[cur])cur++;
   if(!/^Construction\s*:\s*\S/i.test(clean[cur]??""))return ambiguous();
   pos.push(cur);cur++;while(cur<lines.length&&!clean[cur])cur++;
   const text=normalize(pos.map(i=>clean[i]).join(" "));if(!cleanProduct(text))return ambiguous();
   specs.set(k.key,{lines:pos,text});claim(start,pos.at(-1)!);
  }
  if(!specs.size||orders.some(o=>!specs.has(o.key)))return ambiguous();
  // Unmatched complete specification-only blocks contain no ordered quantity.
  // They are retained in the source, claimed against accidental standalone rows,
  // but neither inferred as demand nor assigned to any other item.
  for(const o of orders){const spec=specs.get(o.key)!;if(!add(o.start,o.end,normalize(o.part+" "+o.desc+" "+spec.text),o.qty,o.unit,undefined,undefined,spec.lines))return ambiguous();}
 }else{
  // A blank-spaced cost table is parsed only when every slot has the same
  // physical stride. Costs never participate in the order calculation.
  const start=cur,end=start+12;
  if(end>=lines.length||!/^\d{1,6}$/.test(clean[start])||!idField.test(clean[start+2])||Array.from({length:6},(_,j)=>clean[start+j*2+1]).some(Boolean)||!money.test(clean[start+10])||!money.test(clean[start+12]))return ambiguous();
  const item=field(lines,start+2),base=clean[start+4];let desc=normalize(item.text+" "+base),last=end;const coreAlternatives=[base];
  cur=end+1;while(cur<lines.length&&!clean[cur])cur++;
  // Explicit singular additional-description note is safe only for a single
  // completed row. An apparent next row or unlabelled content stays unresolved.
  if(cur<lines.length&&qualifier.test(clean[cur])){const note=clean[cur],technical=note.replace(/^additional\s+description\s*[-:\u2013\u2014]\s*/i,"");if(!cleanProduct(technical))return ambiguous();desc=normalize(desc+" "+note);coreAlternatives.splice(0,1,normalize(base+" "+note),normalize(base+" — "+technical));last=cur;cur++;while(cur<lines.length&&!clean[cur])cur++;}
  if(cur<lines.length&&!signature.test(clean[cur])&&!footer.test(clean[cur]))return ambiguous();
  if(!cleanProduct(base)||!add(start,last,desc,field(lines,start+8),field(lines,start+6),[{label:"item",...item.span,text:item.text}],coreAlternatives))return ambiguous();
 }
 // Once the table ends, another plausible order row or header is a competing scope, not a signature.
 for(let k=cur;k<lines.length;k++){
  const t=clean[k];if(!t)continue;
  const orderAtEnd=/\b(\d(?:[\d,.]*\d)?)\s+([A-Za-z][A-Za-z0-9 .]{0,23})$/.exec(t);
  if(/^\d{1,4}[.)]\s*[\p{L}]/u.test(t)||(orderAtEnd&&qValid(orderAtEnd[1])&&procurementUnit(orderAtEnd[2]))||(qValid(t)&&procurementUnit(clean[k+1]))||schemas.some(sc=>sc.labels.every((re,j)=>re.test(clean[k+j*sc.stride]??""))))return ambiguous();
 }
 if(cur<lines.length)claim(cur,lines.length-1);
 if(!rows.length&&!unresolved.length)return ambiguous();
 // Do not restore an omitted identifier if another row could match the same literal core and amount/unit.
 const conflicts=new Set(rows.filter(r=>r.literalCoreAlternatives?.some(d=>rows.some(o=>o!==r&&o.quantityText===r.quantityText&&procurementUnit(o.unitText)===procurementUnit(r.unitText)&&(o.literalCoreAlternatives?.includes(d)||o.description===d)))));
 for(const r of conflicts)delete r.literalCoreAlternatives;
 return {scope:"recognized",rows,claimedLines:[...claimed].sort((a,b)=>a-b),unresolved,ownerByLine:owners};
}


/** Only the provider's retained, cross-checked body-table proof may authorize
 * canonical TSV cells. The exact tab and physical line offsets remain the
 * authority; unrecognized/malformed tables cannot fall into free text. */
export function parseVerifiedTabularDemandTable(body:string,options?:{hasQuotedHistory?:boolean;nativeBodyTableVerified?:boolean}):PlaintextDemandTable{
 const lines=body.split(/\r?\n/),headers=lines.flatMap((line,i)=>{
   const c=line.split("\t").map(normalize);
   return c.length===3&&schemas[0].labels.every((re,j)=>re.test(c[j]))?[i]:[];
 });
 if(!headers.length)return empty();
 const claimedLines=lines.map((_,i)=>i+1),unresolved=headers.map(i=>i+1),ambiguous=():PlaintextDemandTable=>({scope:"ambiguous",rows:[],claimedLines,unresolved,ownerByLine:[]});
 if(!options?.nativeBodyTableVerified||options.hasQuotedHistory||headers.length!==1||body.length>48000||lines.length>1000)return ambiguous();
 const at=headers[0],pre=lines.slice(0,at);
 if(!pre.some(s=>request.test(s))||pre.some(s=>s.includes("\t")||history.test(s)||untrusted.test(s)||quoteReply.test(s)))return ambiguous();
 const rows:PlaintextTableRow[]=[],owners:PlaintextDemandTable["ownerByLine"]=[];
 let i=at+1;
 for(;i<lines.length&&lines[i].includes("\t");i++){
   const raw=lines[i],parts=raw.split("\t");
   if(parts.length!==3||rows.length>=80)return ambiguous();
   const [desc,q,u]=parts.map(s=>s.trim());
   if(!cleanProduct(desc)||!qValid(q)||!procurementTableUnit(u))return ambiguous();
   const qStart=parts[0].length+1+parts[1].length-parts[1].trimStart().length;
   const uStart=parts[0].length+1+parts[1].length+1+parts[2].length-parts[2].trimStart().length;
   rows.push({sourceLine:i+1,headerLine:at+1,description:normalize(desc),quantityText:q,unitText:u,quantitySpan:{sourceLine:i+1,from:qStart,to:qStart+q.length},unitSpan:{sourceLine:i+1,from:uStart,to:uStart+u.length},sourceLines:[i+1],rawText:raw,...(ambiguousTextOrderQuantityCell(q)?{quantityAmbiguous:true as const}:{})});
   owners.push({sourceLine:i+1,owner:i+1});
 }
 if(!rows.length||lines.slice(i).some(s=>s.includes("\t")||history.test(s)||/\b\d+(?:[.,]\d+)?\s*(?:pcs?|nos|each|sets?|packs?|units?)\b/i.test(s)||request.test(s)))return ambiguous();
 return {scope:"recognized",rows,claimedLines:lines.map((_,j)=>j+1).filter(n=>n>=at+1),unresolved:[],ownerByLine:owners};
}
