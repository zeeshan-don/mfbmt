import { singleStockRow } from "./singleStockRow";
import type {RequisitionAppendixEvidence,RequisitionAppendixSpan,RequisitionGasketSection} from "./requisitionAppendix";
import {requisitionGrid} from "./requisitionGrid";
import type { ExtractedTable } from "./documents-core";
import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";

type SourceLine = { n: number; s: string };
type Result = {kind:"absent"} | {kind:"hold"; reason:string} |
  {kind:"verified"; headersOriginal?:string[]; recoveredWrappedDetails?:boolean; technicalAppendix?:RequisitionAppendixEvidence[]; referenceAppendix?:RequisitionAppendixSpan[]; authoredTrailingNote?:{row:number;line:number}; technicalRequirements?:ReadonlyMap<number,RequisitionGasketSection>; unresolvedContext?:string; table:ExtractedTable; spans:Array<{from:number;to:number}>};

const lower = (s:string) => s.toLowerCase().replace(/[.:]$/,"").trim();
const descHeader = /^(?:text|description|item description|material description|particulars|product description)$/;
const qtyHeader = /^(?:qty|quantity|required qty|requested quantity)$/;
const uomHeader = /^(?:unit|units|uom|unit of measure)$/;
const makerHeader = /^(?:manufacturer|maker|brand)$/;
const partHeader = /^(?:part (?:number|no)|part #|manufacturer part number)$/;
const request = /\b(?:please|kindly|pls|request(?:ing)?|can you|could you|we (?:need|require))\b[\s\S]{0,110}?\b(?:quot(?:e|ation)|pric(?:e|ing)|offer|below|following)\b|\brequest for quotation\b/i;
const history = /^(?:>|from:\s|on .{1,220} wrote:|[-_ ]{2,}(?:original|forwarded) message)|\b(?:do not (?:quote|supply)|not (?:an? )?(?:RFQ|quote request)|sample only|example only|for (?:your )?reference only|cancel(?:led|ed)|please disregard)\b/im;
const footer = /^(?:thank(?:s|\s+you)\b(?:\s*(?:and|[&,\-/])\s*(?:best\s+)?regards?)?[\s!.,:*]*$|(?:kind|best|warm)?\s*regards[\s!.,:*]*$|(?:kindly|please)\s+(?:provide|include|mention|confirm|state)\s+(?:the\s+)?following\s+in\s+your\s+(?:offer|response|proposal|quot(?:e|ation))\s*[:.]?\s*$)/i;
const extra = /(?:\b(?:also (?:quote|include|supply|require)|additional items?|add another|instead of|replace with|optional items?|as an alternative|except (?:for|line)|exclude (?:item|line)|not required)\b|\b(?:plus|and)\s+\d+\s*(?:pcs?|pieces?|sets?|units?|kg)\b)/i;
const qtyText = /^([1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?|(?:0|[1-9]\d*)(?:\.\d+)?)(?:\s+([a-z][a-z.]{0,14}))?$/i;
const product = (s:string) => s.length >= 2 && s.length <= 600 && /\p{L}/u.test(s) &&
  !qtyText.test(s) && !procurementUnit(s) && !footer.test(s) && !extra.test(s) && !/^(?:note|total|subtotal|remarks?|continued)\b/i.test(s);

/** Recognizes complete vertical (one cell per line) schedules in the authored body.
 * A supported header commits us to accounting for the entire block: no skipping bad
 * rows or re-synchronizing partway through a row. No catalogue of particular buyers,
 * part numbers or prices. No inference of units, quantities or missing cells.
 */
export function verifyBodySchedule(body:string): Result {
  const req = requisitionGrid(body); if (req.kind !== "absent") return req;
  const entries:SourceLine[] = body.split(/\r?\n/).flatMap((s,i)=>s.trim() ? [{n:i+1,s:s.trim()}] : []);
  const bundle = checkExplicitSetSchedule(body, entries);
  if (bundle.kind !== "absent") return bundle;
  const indexed = checkWrappedIndexedSchedule(body, entries);
  if (indexed.kind !== "absent") return indexed;
  const compact = checkCompactNumberedRequest(body, entries);
  if (compact.kind !== "absent") return compact;
  const h = entries.map(x=>lower(x.s));
  const layouts = h.flatMap((v,i) => descHeader.test(v) && qtyHeader.test(h[i+1]??"") && uomHeader.test(h[i+2]??"")
    ? [{i,count:3,kind:"separate" as const}]
    : makerHeader.test(v) && partHeader.test(h[i+1]??"") && descHeader.test(h[i+2]??"") && qtyHeader.test(h[i+3]??"")
      ? [{i,count:4,kind:"inline" as const}] : [] as Array<{i:number;count:number;kind:"inline"|"separate"}>);
  const columnLabel=(s:string) => descHeader.test(s) || qtyHeader.test(s) || uomHeader.test(s) || makerHeader.test(s) || partHeader.test(s) || /^(?:sku|s[. /]?no|item(?: code| no| number)?|description of goods|details?|product|material|location|site|remarks?)$/.test(s);
  if (!layouts.length) {
    const stock=singleStockRow(body); if(stock) return stock;
    const full=checkColumnSchedule(body);
    if(full.kind!=="absent")return full;
    const headerWithQty=h.some((v,i)=>qtyHeader.test(v) && h.slice(Math.max(0,i-4),i+5).filter(columnLabel).length>=3);
    return headerWithQty ? {kind:"hold",reason:"A body table is present, but its columns could not all be mapped."} : {kind:"absent"};
  }
  const hold = (reason:string):Result => ({kind:"hold",reason});
  if (body.length > 150000 || entries.length>3500 || layouts.length!==1 || history.test(body) || extra.test(body))
    return hold("The original message contains a second, quoted, conditional or oversized schedule.");
  const {i,count,kind} = layouts[0];
  if (i>0 && columnLabel(h[i-1]) || columnLabel(h[i+count] ?? "")) return hold("The original header has more columns than the verified layout.");
  const pre=entries.slice(0,i);
  if (!request.test(pre.map(e=>e.s).join("\n")) || pre.some(e=>qtyText.test(e.s) || /\d+\s*(?:pcs?|pieces?|sets?|units?|kg)\b/i.test(e.s)))
    return hold("The current request or scope outside the table is unclear.");
  const tail = entries.slice(i+count);
  const stop = tail.findIndex(e=>footer.test(e.s));
  const data = stop<0 ? tail : tail.slice(0,stop);
  const suffix = stop<0 ? [] : tail.slice(stop+1);
  if (suffix.some(e=>qtyText.test(e.s) || /\b\d+(?:[.,]\d+)?\s*(?:pcs?|pieces?|sets?|kits?|units?|kg|packs?|nos)\b/i.test(e.s) || qtyHeader.test(lower(e.s)) || descHeader.test(lower(e.s))))
    return hold("A possible requested quantity appears after the table.");
  if (!data.length || data.length>2500) return hold("The body schedule is empty or too large.");
  const rows:ExtractedTable["rows"] = [], spans:Array<{from:number;to:number}> = [];
  for (let n=0; n<data.length;) {
    const first=data[n];
    if(kind==="separate") {
      if(n+2>=data.length || !product(first.s) || !qtyText.test(data[n+1].s) || qtyText.exec(data[n+1].s)?.[2] ||
        procurementQuantity(data[n+1].s).quantity==null || !procurementUnit(data[n+2].s))
        return hold("A description, quantity or unit is missing or ambiguous in the original body table.");
      rows.push({rowNumber:first.n,cells:[first.s,data[n+1].s,data[n+2].s]});
      spans.push({from:first.n,to:data[n+2].n}); n+=3;
    } else {
      const part=data[n+1];
      if(!part || part.n!==first.n+1 || !/^[\p{L}0-9][\p{L}0-9 &./()-]{0,70}$/u.test(first.s) ||
        !/^[a-z0-9][a-z0-9._/-]{0,99}$/i.test(part.s) || !/\d/.test(part.s))
        return hold("A manufacturer or part number could not be mapped to its original row.");
      let q=n+2;
      // Wrapped descriptions are only accepted within a single physical paragraph.
      // A blank between fields is a row boundary for this inline-quantity layout.
      while(q<data.length && q-n<=9 && !qtyText.test(data[q].s) &&
        data[q].n===data[q-1].n+1 && product(data[q].s)) q++;
      const end=data[q];
      if(q===n+2 || !end || end.n!==data[q-1].n+1 || !qtyText.exec(end.s)?.[2] ||
        !procurementQuantity(end.s).unit || procurementQuantity(end.s).quantity==null ||
        q+1<data.length && data[q+1].n===end.n+1)
        return hold("Wrapped descriptions and quantity boundaries could not be verified.");
      rows.push({rowNumber:first.n,cells:[first.s,part.s,data.slice(n+2,q).map(e=>e.s).join(" "),end.s]});
      spans.push({from:first.n,to:end.n}); n=q+1;
    }
  }
  return {kind:"verified",spans,table:{
    id:"email-body:vertical:1",source:"Email body",sheet:null,page:null,slide:null,units:[],confidence:"HIGH",
    header:kind==="separate"?["Description","Quantity","Unit"]:["Manufacturer","Part number","Description","Quantity"],
    rows,
  }};
}


/** Prove the native table and the retained authored body describe identical cells.
 * Multiple tables, clipped/merged content and conflicting multipart alternatives are
 * not upgraded. Line references always point into the retained plain-text body.
 */
export function verifyNativeBodySchedule(body:string,tables:readonly ExtractedTable[],simpleOriginal:boolean):Result {
  if (tables.length!==1) return {kind:"absent"};
  const t=tables[0],head=t.header.map(lower);
  const separate=head.length===3 && descHeader.test(head[0]) && qtyHeader.test(head[1]) && uomHeader.test(head[2]);
  const inline=head.length===4 && makerHeader.test(head[0]) && partHeader.test(head[1]) && descHeader.test(head[2]) && qtyHeader.test(head[3]);
  if (!separate && !inline) return {kind:"absent"};
  const hold=():Result=>({kind:"hold",reason:"The complete HTML table could not be confirmed against the retained message body."});
  if (!simpleOriginal || !t.rows.length || t.rows.length>=500 || t.rows.some(r=>r.merged || r.cells.length!==head.length || r.cells.some(c=>!c.trim() || /[\r\n\t]/.test(c)))) return hold();
  const lines=body.split(/\r?\n/);
  const same=(a:string,b:string)=>a.replace(/\s+/g," ").trim()===b.replace(/\s+/g," ").trim();
  const sameCells=(line:string,cells:string[])=>{const values=line.split("\t");return values.length===cells.length && values.every((v,i)=>same(v,cells[i]));};
  const starts=lines.flatMap((v,i)=>sameCells(v,t.header)?[i]:[]);
  if(starts.length!==1) return hold();
  const at=starts[0];
  if(!t.rows.every((r,i)=>sameCells(lines[at+1+i]??"",r.cells))) return hold();
  const before=lines.slice(0,at),after=lines.slice(at+1+t.rows.length);
  if(before.some(s=>s.includes("\t")) || after.some(s=>s.includes("\t"))) return hold();
  const transcribed=[...before,...t.header,...t.rows.flatMap(r=>[...(inline?[""]:[]),...r.cells]),...after].join("\n");
  const proof=verifyBodySchedule(transcribed);
  if(proof.kind!=="verified" || proof.table.rows.length!==t.rows.length) return hold();
  return {kind:"verified",table:{...proof.table,rows:proof.table.rows.map((r,i)=>({...r,rowNumber:at+2+i}))},
    spans:t.rows.map((_,i)=>({from:at+2+i,to:at+2+i}))};
}


/** Column-scoped body schedules from plain-text mail transforms.
 * Preserve unknown project columns verbatim, and require every data cell to sit
 * at a consistent physical stride. Optional **empty** cells still occupy a slot.
 */
function checkColumnSchedule(body:string):Result {
  const lines=body.replace(/\r\n?/g,"\n").split("\n");
  type Col="desc"|"qty"|"unit"|"id"|"part"|"note"|"site"|"price";
  const role=(s:string):Col|null=>{
    const t=lower(s);
    if(/^(?:description|details|particulars|item description|material description)$/.test(t))return "desc";
    if(/^(?:order |requested |req(?:uired)? )?(?:qty|quantity)$/.test(t))return "qty";
    if(/^(?:order )?(?:unit|uom|unit of measure)$/.test(t))return "unit";
    if(/^(?:pr|pr no|requisition(?: no| number)?|line(?: no| number)?|serial(?: no| number)?|sr no)$/.test(t))return "id";
    if(/^(?:code|item|item code|part number|material code|sku)$/.test(t))return "part";
    if(/^(?:additional details|additional description|remarks|technical details|specification)$/.test(t))return "note";
    if(/^(?:plant|site|location|department|cost cent(?:er|re))$/.test(t))return "site";
    if(/^(?:line|unit|total) (?:cost|price)$/.test(t))return "price";
    return null;
  };
  const held=(reason:string):Result=>({kind:"hold",reason});
  const blocks:Array<{at:number;stride:number;cols:Col[];names:string[]}>=[];
  for(let at=0;at<lines.length;at++){
    if(!role(lines[at]) || at>0 && role(lines[at-1]) || at>1 && !lines[at-1].trim() && role(lines[at-2]))continue;
    const stride=lines[at+1]?.trim()?1:2;
    const cols:Col[]=[],names:string[]=[];
    for(let k=at;k<lines.length&&cols.length<13;k+=stride){
      if(stride===2 && k>at && lines[k-1].trim()) break;
      const col=role(lines[k]); if(!col)break;
      cols.push(col);names.push(lines[k].trim());
    }
    if(cols.length>=4&&cols.includes("desc")&&cols.includes("qty")&&cols.includes("unit")) blocks.push({at,stride,cols,names});
  }
  if(!blocks.length)return {kind:"absent"};
  if(blocks.length!==1||history.test(body)||extra.test(body)||lines.length>4000) return held("A quoted, conflicting, repeated or oversized table cannot be verified.");
  const {at,stride,cols,names}=blocks[0];
  const prior=lines.slice(0,at).join("\n");
  if(!request.test(prior) || /\d+\s*(?:pcs?|pieces?|kg|sets?|packs?)\b/i.test(prior))return held("Demand outside the table is unclear.");
  for(const required of ["desc","qty","unit","id","part"] as Col[])if(cols.filter(c=>c===required).length>1) return held("Duplicate column roles require confirmation.");
  const firstRole=cols[0];if(firstRole!=="id"&&firstRole!=="part")return held("The row identity column could not be verified.");
  const rows:ExtractedTable["rows"]=[],spans:Array<{from:number;to:number}>=[];
  const identity=(s:string)=>/^[a-z0-9][a-z0-9._/-]{0,64}$/i.test(s)&&/\d/.test(s);
  const validCell=(tag:Col,c:string)=>
    !(c.length>1500 || tag==="desc"&&!product(c) ||
      tag==="qty"&&(!qtyText.test(c)||qtyText.exec(c)?.[2]||procurementQuantity(c).quantity==null) ||
      tag==="unit"&&!procurementUnit(c)&&!/^[a-z]{1,10}$/i.test(c) ||
      (tag==="id"||tag==="part")&&!identity(c) || tag==="price"&&c!==""&&!/^[\d .,]+$/.test(c));
  const canRecoverWrap=stride===1 && cols.join(",")==="id,part,desc,note,qty,unit,site";
  let k=at+cols.length*stride,partial:string|null=null,recoveredWrap=false;
  while(k<lines.length && lines[k]?.trim()){
    // A footer starts only on a clean record boundary, never inside a record.
    if(footer.test(lines[k].trim())) break;
    if(!identity(lines[k].trim())) { if(!rows.length)return held("The first original source row was not identifiable.");partial="Unclassified text follows the source table.";break;}
    const fixed=cols.map((_,i)=>lines[k+i*stride]?.trim()??"");
    const fixedValid=cols.every((tag,i)=>{
      const index=k+i*stride;
      return index<lines.length && !(stride===2&&index>k&&lines[index-1].trim()) && validCell(tag,fixed[i]);
    });
    let cells=fixedValid?fixed:null;
    let consumed=cols.length*stride;
    // A one-cell-per-line mailer can wrap a longer, comma-delimited
    // specification. Only recover this anchored seven-column layout; do
    // not infer an omitted empty cell or guess where arbitrary text belongs.
    if (!cells && canRecoverWrap) {
      const [id,part,desc,note,line2,qty,unit,site] = lines.slice(k,k+8).map(s=>s.trim());
      const word = note?.match(/^\S+/)?.[0];
      const next = lines[k+8]?.trim();
      const atEnd = lines.slice(k+8).every(s=>!s.trim());
      const nextIsFooter = footer.test(lines.slice(k+8).find(s=>s.trim())?.trim()??"");
      const nextIsRow = Boolean(next && identity(next) && identity(lines[k+9]?.trim()??"") &&
        product(lines[k+10]?.trim()??""));
      if (site && identity(site) && validCell("id",id) && validCell("part",part) && product(desc) &&
          product(note) && note.endsWith(",") && !/[,;:/-]$/.test(desc) && word &&
          // The first specification line demonstrates that the description
          // plus the next word would have fit. An apparent description wrap
          // cannot be moved into the separate details cell.
          desc.length+1+word.length<=note.length &&
          product(line2) && /^[\p{L}\d]/u.test(line2) &&
          validCell("qty",qty) && validCell("unit",unit) &&
          (atEnd || nextIsFooter || nextIsRow)) {
        cells=[id,part,desc,note+" "+line2,qty,unit,site];
        consumed=8;
        recoveredWrap=true;
      }
    }
    if(!cells)return held("A product, quantity, unit or identifier is missing or shifted.");
    const lastNonempty=cells.reduce((end,c,i)=>c?i:end,0);
    rows.push({rowNumber:k+1,cells});spans.push({from:k+1,to:k+lastNonempty*stride+(consumed-cols.length*stride)+1});
    k+=consumed;
    if(stride===2 && k<=lines.length&&lines[k-1]?.trim())return held("The spacing between source rows changed.");
  }
  if(!rows.length)return held("No complete source rows were found.");
  const tail=lines.slice(k).map(s=>s.trim()).filter(Boolean);
  if(tail.length && (!footer.test(tail[0]) || tail.some(s=>qtyText.test(s)||/\d+\s*(?:pcs?|pieces?|kg|sets?)\b/i.test(s) || qtyHeader.test(lower(s)))))partial="Text outside the extracted table still needs reconciliation.";
  // A recovered wrap can be trusted only when every source row reconciles
  // and the independent requisition/item-code anchors are unique.
  if (recoveredWrap && (partial || rows.length<2 ||
      new Set(rows.map(r=>JSON.stringify(r.cells.slice(0,2)))).size!==rows.length)) {
    return held("Wrapped source details could not be reconciled to a complete table.");
  }
  const header=names.map((name,i)=>cols[i]==="desc"?"Description":cols[i]==="qty"?"Quantity":cols[i]==="unit"?"Unit":name);
  // A sole immediately trailing, explicitly labeled description can be
  // retained as its own original text cell. No price, alternative line, or
  // quoted/later request is treated as a technical note. Keep the commercial
  // reconciliation hold: the note is not an approved product spec.
  const extraLine=tail[0]?.match(/^Additional description\s*[-:]\s*(\S.{2,297})$/i);
  const notProductSpec=/\b(?:quote|quotation|price|cost|order|include|exclude|supply|add|additional items?|attached|instead|alternative|replace|ship|deliver|proceed|requirement|pack)\b|\b\d+(?:[.,]\d+)?\s*(?:pcs?|pieces?|nos|each|ea|sets?|kg|packs?)\b/i;
  const words=(value:string)=>new Set((value.toLowerCase().match(/\p{L}{4,}/gu)??[]).map(word=>word.replace(/s$/,"")));
  const desc=rows[0].cells[cols.indexOf("desc")];
  const sourceWords=words(desc);
  const technicalExtra=partial==="Text outside the extracted table still needs reconciliation." &&
    rows.length===1 && cols.join(",")==="id,part,desc,unit,qty,price,price" &&
    rows[0].cells[5]==="" && rows[0].cells[6]==="" && extraLine && !notProductSpec.test(extraLine[1]) &&
    [...words(extraLine[1])].filter(word=>sourceWords.has(word)).length>=2 &&
    tail.length>=2 && footer.test(tail[1]) && tail.slice(2).every(line=>!notProductSpec.test(line) && !qtyText.test(line));
  const table:ExtractedTable={id:"email-body:columns:1",source:"Email body",sheet:null,page:null,slide:null,confidence:"HIGH",units:[],
    header:technicalExtra?[...header,"Additional description after table"]:header,
    rows:technicalExtra?[{...rows[0],cells:[...rows[0].cells,tail[0]]}]:rows};
  return {kind:"verified",table,spans,headersOriginal:names,...(recoveredWrap?{recoveredWrappedDetails:true}:{}),
    ...(technicalExtra?{authoredTrailingNote:{row:rows[0].rowNumber,line:k+lines.slice(k).findIndex(s=>s.trim())+1}}:{}),
    ...(partial?{unresolvedContext:partial}:{})};
}


// A plain-text mail conversion may preserve table columns on one physical line,
// then wrap the explicit per-item note over several following lines. A complete
// numbered run and the note marker make the split observable; without them do
// not pick a number from a specification or a note.
function checkWrappedIndexedSchedule(body: string, entries: readonly SourceLine[]): Result {
  const header = /^(?:number|line(?: no\.?)?|no\.?)\s+(?:item\s+)?description\s+(?:unit of measure|uom)\s+(?:quantity|qty)\s+external\s*note$/i;
  const candidates = entries.flatMap(({s}, i) => header.test(s) ? [i] : []);
  if (!candidates.length) return {kind:"absent"};
  const hold = (reason: string): Result => ({kind:"hold",reason});
  const at = candidates[0];
  if (candidates.length !== 1 || history.test(body) || body.length > 20_000 || entries.length > 1500) {
    return hold("The numbered body schedule is quoted, repeated, or incomplete.");
  }
  const intro = entries.slice(0,at).map(row => row.s).join("\n");
  if (!request.test(intro) || extra.test(intro) || /\b\d[\d.,]*\s+(?:pcs?|each|sets?|packs?|units?|kg)\b/i.test(intro)) {
    return hold("The current request or its scope outside the numbered table is unclear.");
  }
  const rowStart = /^([1-9]\d{0,2})\s+(.+?)\s+([a-z][a-z.]{0,14})\s+([\d,.]+)\s+(;\s*item\s+(?:text|note)\s*:\s*.*)$/i;
  const rows: ExtractedTable["rows"] = [];
  const spans: Array<{from:number;to:number}> = [];
  let n = at + 1;
  for (; n < entries.length && !footer.test(entries[n].s); ) {
    const first = entries[n], match = rowStart.exec(first.s);
    if (!match || Number(match[1]) !== rows.length + 1 || !product(match[2]) ||
        !qtyText.test(match[4]) || procurementQuantity(match[4]).quantity == null) {
      return hold("A numbered row lost its description, written unit, quantity, or item-note marker.");
    }
    const [ , label, description, unit, quantity, firstNote] = match;
    const note = [firstNote];
    let last = first.n;
    n += 1;
    while (n < entries.length && !rowStart.test(entries[n].s) && !footer.test(entries[n].s)) {
      const next = entries[n];
      if (new RegExp(`^${rows.length + 2}\\s`).test(next.s) || /;\s*item\s+(?:text|note)\s*:/i.test(next.s) ||
          extra.test(next.s) || next.n !== last + 1 || note.length >= 30) {
        return hold("An item note could not be separated from another possible request row.");
      }
      note.push(next.s);
      last = next.n;
      n += 1;
    }
    // Keep note wording as a separate source cell so dimensions and quantities
    // in it never overwrite the ordered unit/count or a neighbor's attributes.
    rows.push({rowNumber:first.n,cells:[label,description,unit,quantity,note.join("\n")]});
    spans.push({from:first.n,to:last});
  }
  const tail = entries.slice(n).slice(1);
  if (!rows.length || tail.some(({s}) => rowStart.test(s) || extra.test(s) || /\b\d[\d.,]*\s+(?:pcs?|each|sets?|packs?|units?|kg)\b/i.test(s))) {
    return hold("Text after the numbered schedule may contain another request.");
  }
  const headers = ["Number","Description","Unit","Quantity","External note"];
  return {kind:"verified",headersOriginal:entries[at].s.split(/\s+(?=Description\b|Unit of Measure\b|UOM\b|Quantity\b|Qty\b|External\s*Note\b)/i),spans,
    unresolvedContext:"The numbered rows are verified. Their external item notes remain separate and may contain sourcing requirements.",
    table:{id:"email-body:indexed-wrapped:1",source:"Email body",sheet:null,page:null,slide:null,units:[],confidence:"HIGH",header:headers,rows}};
}


/** Read complete numbered product lists with written terminal units and
 * quantity delimiters. A size, grade, model, or number anywhere else is not
 * a quantity. Keep the whole series held when a row or scope is missing. */
function checkCompactNumberedRequest(body:string, entries:readonly SourceLine[]):Result {
  const orderLine = /^([1-9]\d{0,2})[.)]\s*(.+?)\s*[-–]\s*([0-9][\d,.]*)\s*(pcs?|pieces?|nos\.?|each|ea|sets?|packs?|kg|mtrs?)\.?$/i;
  const first = entries.findIndex(({s}) => /^1[.)]\s*/.test(s) && orderLine.test(s));
  if (first === -1) return {kind:"absent"};
  const intro = entries.slice(0,first).map(({s})=>s).join("\n");
  if (!request.test(intro)) return {kind:"absent"};
  const hold = (reason:string):Result => ({kind:"hold",reason});
  if (body.length > 20_000 || history.test(body) || extra.test(intro) ||
      /\b\d[\d,.]*\s*(?:pcs?|pieces?|nos|each|ea|set|pack|kg)\b/i.test(intro) ||
      /^(?:[1-9]\d{0,2})[.)]/m.test(intro)) {
    return hold("The compact numbered list has competing or quoted scope.");
  }
  const rows: ExtractedTable["rows"] = [];
  const spans: Array<{from:number;to:number}> = [];
  const tailStart = entries.findIndex(({s},i)=>i>first && footer.test(s));
  const end = tailStart === -1 ? entries.length : tailStart;
  for (const line of entries.slice(first,end)) {
    const next = orderLine.exec(line.s);
    if (!next || Number(next[1]) !== rows.length+1 || !product(next[2]) ||
        !qtyText.test(next[3]) || !procurementUnit(next[4]) || procurementQuantity(next[3]).quantity == null) {
      return hold("A compact numbered row is missing a safely bounded description, quantity, or written unit.");
    }
    rows.push({rowNumber:line.n,cells:[next[1],next[2],next[3],next[4]]});
    spans.push({from:line.n,to:line.n});
  }
  if (tailStart !== -1 && entries.slice(tailStart+1).some(({s})=>
      orderLine.test(s) || extra.test(s) || /\b\d[\d,.]*\s*(?:pcs?|pieces?|nos|each|ea|sets?|packs?|kg)\b/i.test(s))) {
    return hold("A possible demand row remains outside the numbered list.");
  }
  return {kind:"verified",spans,table:{
    id:"email-body:compact-numbered:1",source:"Email body",sheet:null,page:null,slide:null,units:[],confidence:"HIGH",
    header:["Line","Description","Quantity","Unit"],rows,
  }};
}


/** A printed Qty/Set header gives component counts a different role from the
 * single explicit ordered quantity in SET. Capture the requested bundle as
 * one line and keep component counts, size and certificate on that one line. */
function checkExplicitSetSchedule(body:string, entries:readonly SourceLine[]):Result {
  const heading = /^(?:sl\s*#|s\.?\s*no\.?|line\s*#)\s+description\s+qty\s*[/]\s*set(?:\s+(?:price|unit price))?$/i;
  const headings = entries.flatMap(({s},i)=>heading.test(s)?[i]:[]);
  if (!headings.length) return {kind:"absent"};
  const at = headings[0];
  const hold = (reason:string):Result=>({kind:"hold",reason});
  const intro = entries.slice(0,at).map(({s})=>s).join("\n");
  if (headings.length !== 1 || body.length>20_000 || history.test(body) || !request.test(intro) || extra.test(intro)) {
    return hold("The quote scope for the set schedule cannot be verified.");
  }
  const composition = entries[at+1];
  const components = composition?.s.split(/\s+\+\s+/) ?? [];
  if (components.length<2 || components.length>12 || components.some(component => {
    const cell = /^(\d{1,6})\s+(.+)$/.exec(component);
    return !cell || Number(cell[1]) < 1 || !product(cell[2]) || /\b(?:(or|either|alternatively|optional|instead))\b/i.test(cell[2]);
  })) return hold("The composition or per-set counts could not be verified.");
  const details: string[] = [];
  let n = at + 2;
  const labels = new Set<string>();
  for (; n<entries.length; n++) {
    const detail = /^(size|certificate(?: required)?)\s*:\s*(\S.{0,140})$/i.exec(entries[n].s);
    if (!detail) break;
    const label = detail[1].toLowerCase().replace(/\s+required$/,"");
    if (labels.has(label) || extra.test(detail[2])) return hold("The set has conflicting technical details.");
    labels.add(label);
    details.push(entries[n].s);
  }
  const order = entries[n];
  const quantity = order?.s.match(/^([1-9]\d{0,8})\s+(set[s]?)$/i);
  if (!quantity) return hold("No separate ordered set count was stated.");
  const tail = entries.slice(n+1).filter(({s})=>!footer.test(s));
  if (tail.some(({s})=>extra.test(s) || /\b\d[\d,.]*\s*(?:pcs?|each|sets?|kits?|kg)\b/i.test(s))) {
    return hold("Another possible order quantity appears outside the set row.");
  }
  return {kind:"verified",spans:[{from:composition.n,to:order.n}],headersOriginal:["Description","Qty/Set","Price"],
    unresolvedContext:"The buyer requested one complete set configuration. The components and technical notes must stay together when choosing suppliers.",
    table:{id:"email-body:configured-set:1",source:"Email body",sheet:null,page:null,slide:null,units:[],confidence:"HIGH",
      header:["Description","Quantity","Unit","Set specifications"],
      rows:[{rowNumber:composition.n,cells:[composition.s,quantity[1],quantity[2],details.join("\n")]}]}};
}
