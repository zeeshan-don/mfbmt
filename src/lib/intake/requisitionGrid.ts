import {bindRequisitionAppendix,proveClosedRequisitionAppendix} from "./requisitionAppendix";
import type {ExtractedTable} from "./documents-core";
import {procurementQuantity,procurementUnit} from "../catalog/procurementUnits";

// Domain of the closed proof: acknowledge only a plain RFQ preamble and
// the explicitly recognized commercial clauses. Anything else in the authored
// prefix can be additional demand and must not inherit a "complete body" mark.
const simpleRequest = /^(?:(?:please|kindly)\s+(?:quote|(?:provide|send|submit)\s+(?:us\s+)?(?:your\s+)?(?:most\s+)?(?:competitive\s+)?(?:a\s+)?quotation)|we\s+would\s+(?:greatly\s+)?appreciate\s+it\s+if\s+you\s+could\s+(?:provide|send)\s+(?:your\s+)?(?:most\s+)?(?:competitive\s+)?(?:a\s+)?quotation)(?:\s+(?:for\s+)?(?:our requisition|(?:the\s+)?(?:following|below)\s+items))?(?:\s+on\s+(?:ex[- ]works|EXW)\s+terms)?(?:\s+at\s+your\s+earliest\s+convenience)?[.!]?$/i;
const documents = /^(?:additionally,\s+)?(?:please|kindly)\s+(?:provide|include)\s+(.+?)\.?$/i;
const requestable = /^(?:data\s*sheets?|packaging details|gross weight)$/i;
function closedPreamble(lines:readonly string[]) {
  const text=lines.join(" ").replace(/\s+/g," ").trim().split(/(?<=[.!])\s+(?=(?:additionally,\s+)?(?:please|kindly)\s+(?:provide|include)\b)/i);
  if (!text.length || text.length>2 || !simpleRequest.test(text[0])) return false;
  if (text.length===1) return true;
  const docs=documents.exec(text[1]);
  if (!docs) return false;
  const clauses=docs[1].split(/,\s*(?:and\s+)?|\s+and\s+/i);
  return clauses.length<=3 && new Set(clauses.map(clause=>clause.toLowerCase().replace(/\s+/g,""))).size===clauses.length &&
    clauses.every(clause=>requestable.test(clause));
}


// A requisition number is not the line number, buyer reference, or quantity.
// Require every named field on its own source line. Treat trailing material
// as unbound context: never attach specs from a second block by proximity.
export function requisitionGrid(body:string) {
  const lines=body.replace(/\r\n?/g,"\n").split("\n").map(s=>s.trim());
  const header=[/^(?:PR|requisition) (?:NO\.?|number)$/i,/^(?:PR|requisition) line (?:item|number)$/i,/^(?:BPN|buyer part number)$/i,/^(?:qty|quantity)$/i,/^(?:oum|uom|unit of measure)$/i,/^(?:descp|description|item description)$/i];
  const hits=lines.flatMap((_,i)=>header.every((h,j)=>h.test(lines[i+j]??""))?[i]:[]);
  if(!hits.length)return {kind:"absent"} as const;
  const held=()=>({kind:"hold",reason:"The authored requisition schedule needs reconciliation."} as const);
  const at=hits[0],pre=lines.slice(0,at),prior=pre.join("\n");
  if(hits.length!==1 || lines.length>3000 || body.length>150000 || /^(?:>|from:|on .{1,220} wrote:|[- ]*(?:original|forwarded) message)/im.test(body)
    || /\b(?:cancel(?:led|ed)?|not required|do not quote|reference only|instead of|exclude)\b/i.test(body)
    || /\bdisregard\b/i.test(prior) || (!closedPreamble(pre) && !/\b(?:please|kindly|could you|if you could|we request)\b[^\n.!?]{0,100}\b(?:quote|quotation|price)\b/i.test(prior)))return held();
  const names=lines.slice(at,at+6), rows:ExtractedTable["rows"]=[],spans:{from:number;to:number}[]=[],seen=new Set<string>();
  let k=at+6;
  const part=/^[a-z0-9][a-z0-9./_-]{0,63}$/i;
  while(k<lines.length){
    while(k<lines.length && !lines[k])k++;
    if(k===lines.length || !/^\d+$/.test(lines[k]))break;
    const cells=lines.slice(k,k+6), [pr,line,ref,quantity,unit,desc]=cells;
    if(cells.length!==6 || !/^\d+$/.test(line)|| !part.test(ref)|| !/^(?:[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*|0)(?:\.\d+)?$/.test(quantity)
      || !(Number(procurementQuantity(quantity).quantity)>0)|| !procurementUnit(unit)||!/\p{L}/u.test(desc)||desc.length>600||seen.has(pr+":"+line))return held();
    seen.add(pr+":"+line);rows.push({rowNumber:k+1,cells});spans.push({from:k+1,to:k+6});k+=6;
  }
  if(!rows.length)return held();
  const closed=closedPreamble(pre) ? proveClosedRequisitionAppendix(lines,k,rows) : null;
  const {notes,technicalAppendix}=closed??bindRequisitionAppendix(lines,k,rows);
  const table:ExtractedTable={id:"email-body:requisition:1",source:"Email body",sheet:null,page:null,slide:null,confidence:"HIGH",units:[],header:[...names.slice(0,3),"Quantity","Unit","Description",...(notes.size?["Technical appendix"]:[])],rows:notes.size?rows.map(r=>({...r,cells:[...r.cells,notes.get(r.rowNumber)??""]})):rows};
  // Exact intake scope is not enough to authorize outreach. The supplier RFQ
  // builder does not yet carry this complete source-bound appendix to the
  // recipient. Keep the existing safety hold even when reconciliation passes.
  return {kind:"verified",table,spans,headersOriginal:names,technicalAppendix,
    ...(!closed
      ? {unresolvedContext:"Requisition references and any additional technical text require reconciliation before outreach."}
      : {referenceAppendix:closed.referenceAppendix,technicalRequirements:closed.technicalRequirements,unresolvedContext:"The technical appendix was reconciled. Include its exact line requirements in the supplier RFQ before outreach."})} as const;
}
