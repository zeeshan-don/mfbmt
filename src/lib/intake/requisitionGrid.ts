import {bindRequisitionAppendix} from "./requisitionAppendix";
import type {ExtractedTable} from "./documents-core";
import {procurementQuantity,procurementUnit} from "../catalog/procurementUnits";

// A requisition number is not the line number, buyer reference, or quantity.
// Require every named field on its own source line. Treat trailing material
// as unbound context: never attach specs from a second block by proximity.
export function requisitionGrid(body:string) {
  const lines=body.replace(/\r\n?/g,"\n").split("\n").map(s=>s.trim());
  const header=[/^(?:PR|requisition) (?:NO\.?|number)$/i,/^(?:PR|requisition) line (?:item|number)$/i,/^(?:BPN|buyer part number)$/i,/^(?:qty|quantity)$/i,/^(?:oum|uom|unit of measure)$/i,/^(?:descp|description|item description)$/i];
  const hits=lines.flatMap((_,i)=>header.every((h,j)=>h.test(lines[i+j]??""))?[i]:[]);
  if(!hits.length)return {kind:"absent"} as const;
  const held=()=>({kind:"hold",reason:"The authored requisition schedule needs reconciliation."} as const);
  const at=hits[0],prior=lines.slice(0,at).join("\n");
  if(hits.length!==1 || lines.length>3000 || body.length>150000 || /^(?:>|from:|on .{1,220} wrote:|[- ]*(?:original|forwarded) message)/im.test(body)
    || /\b(?:cancel(?:led|ed)?|not required|do not quote|reference only|instead of|exclude)\b/i.test(body)
    || /\bdisregard\b/i.test(prior) || !/\b(?:please|kindly|could you|if you could|we request)\b[^\n.!?]{0,100}\b(?:quote|quotation|price)\b/i.test(prior))return held();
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
  const {notes,technicalAppendix}=bindRequisitionAppendix(lines,k,rows);
  const table:ExtractedTable={id:"email-body:requisition:1",source:"Email body",sheet:null,page:null,slide:null,confidence:"HIGH",units:[],header:[...names.slice(0,3),"Quantity","Unit","Description",...(notes.size?["Technical appendix"]:[])],rows:notes.size?rows.map(r=>({...r,cells:[...r.cells,notes.get(r.rowNumber)??""]})):rows};
  return {kind:"verified",table,spans,headersOriginal:names,technicalAppendix,unresolvedContext:"Requisition references and any additional technical text require reconciliation before outreach."} as const;
}
