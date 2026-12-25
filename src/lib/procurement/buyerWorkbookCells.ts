import {workbookTechnicalFields} from "./workbookTechnicalFields";
import {createHash} from "node:crypto";
import {extractExcel} from "../intake/documents-core";
import {readDemandTable} from "../intake/procurementTable";

export async function passiveWorkbook(raw:Buffer){
 const {default:JSZip}=await import("jszip");
 const z=await JSZip.loadAsync(raw),entries=Object.values(z.files);
 if(entries.length>256)return false;
 let total=0;
 for(const e of entries){
  if(e.dir)continue;
  if(!/\.(?:xml|rels)$/i.test(e.name)||/(?:^|\/)(?:externalLinks|embeddings|activeX|controls|connections|queryTables|drawings|media|pivotTables|comments|macrosheets)(?:[./]|$)/i.test(e.name))return false;
  const n=(e as unknown as {_data?:{uncompressedSize?:number}})._data?.uncompressedSize;
  if(typeof n!=="number"||!Number.isSafeInteger(n)||n<0||n>1_048_576||(total+=n)>3_145_728)return false;
  if(/\.rels$/i.test(e.name)){
   if(n>65536)return false;
   const rel=await e.async("string");
   if(/TargetMode\s*=\s*["']External|<!DOCTYPE|<!ENTITY|(?:https?:|file:|ftp:)\/\/(?!(?:schemas\.openxmlformats\.org|schemas\.microsoft\.com)\/)/i.test(rel))return false;
  }
 }
 return true;
}

const unsafe=(s:string)=>s.length>480||/[<>@\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/.test(s)||/^(?:[=+@])|https?:|www\.|\b(?:ignore (?:all |the )?(?:instructions|above)|system prompt|password)\b/i.test(s.trim());
export async function boundedBuyerWorkbook(raw:Buffer, reason?:(reason:string)=>void){
 const hold=(code:string)=>{reason?.(code);return null};
 if(raw.length>131072||!await passiveWorkbook(raw))return hold("unsafe archive");
 const doc=await extractExcel(raw), ts=doc.tables;
 if(!ts||ts.length!==1)return hold("table count");
 const t=ts[0],w=t.workbook;
 if(!w||w.hidden||!t.sheet||unsafe(t.sheet)||w.rows.length>125||w.rows.some(r=>r.hidden||Object.keys(r.cells).length>32||Object.values(r.cells).some(c=>c.mergedFrom||typeof c.value==="string"&&unsafe(c.value))))return hold("hidden, oversized or untrusted cell");
 const demand=readDemandTable(t);if(!demand.recognized||demand.issues.length||!demand.rows.length||demand.rows.length>100)return hold("ambiguous demand table");
 // No formula evaluation. Accept only additions of literal numbers/empty cells on this very row,
 // and compare their independently computed sum to the saved result. Other expressions stay held.
 // Hidden source material never leaves the workbook. Only literal arithmetic inputs
 // referenced by a visible total may be inspected locally and compared to its cached value.
 const hiddenHeaderCols=new Set<number>();
 for(const r of w.rows)for(const [n,c] of Object.entries(r.cells))if(c.hidden)hiddenHeaderCols.add(Number(n));
 const permittedComponentCols=new Set(demand.rows.flatMap(r=>r.components.map(c=>c.address.replace(/\d+$/,""))));
 if([...hiddenHeaderCols].some(n=>!permittedComponentCols.has(w.rows.flatMap(r=>r.cells[n]?[r.cells[n].address]:[])[0]?.replace(/\d+$/,"")??"")))return hold("hidden non-component column");
 const rows=[];
 const first=demand.rows[0],last=demand.rows[demand.rows.length-1];
 const headerCells=first.headers.flatMap(h=>h.headerCells),headerAddresses=new Set(headerCells.map(c=>c.address));
 const headerRow=headerCells.reduce((max,c)=>Math.max(max,Number(c.address.match(/\d+$/)?.[0]??0)),0);
 // Accept only physical mapped header evidence, including a genuinely explicit
 // unit continuation. Do not silently drop a title, note, formula or unknown cell.
 if(w.rows.some(r=>r.rowNumber<=headerRow&&Object.values(r.cells).some(c=>c.formula||(c.value!=null&&c.value!==""&&!headerAddresses.has(c.address)))))return hold("additional material before header");
 if(!headerRow||first.rowNumber!==headerRow+1||w.rows.some(r=>r.rowNumber>last.rowNumber&&Object.values(r.cells).some(c=>c.value!=null&&c.value!=="")))return hold("non-contiguous scope");
 for(const [i,r] of demand.rows.entries()){
   if(r.rowNumber!==first.rowNumber+i||r.issues.some(c=>c!=="unit_missing_or_invalid")||r.quantity==null||r.quantity<=0||!r.description||r.fields.unit?.value&&!r.unit)return hold("unsupported or inconsistent fields");
   const phys=w.rows.find(v=>v.rowNumber===r.rowNumber), quantity=r.fields.quantity, num=r.fields.itemNumber;
   if(!phys||!quantity||num&&String(num.value).trim()!==String(i+1))return hold("unbound serial/quantity");
   if(quantity.hidden||r.fields.description?.hidden||r.fields.unit?.hidden||num?.hidden)return hold("hidden demand field");
   const hiddenAllowed=new Set(r.components.map(v=>v.address));if(Object.values(phys.cells).some(c=>c.hidden&&!hiddenAllowed.has(c.address)))return hold("hidden data outside the sum");
   // A consecutive item-number column may use an inert A(previous)+1 formula.
   // Its first value must be literal 1 and every saved result was checked
   // against the next ordinal above. It is never quantity or spec evidence.
   const previous=i>0?demand.rows[i-1].fields.itemNumber:null;
   const serialFormula=!!num?.formula&&!!previous&&previous.address.replace(/\d+$/,"")===num.address.replace(/\d+$/,"")&&
     Number(previous.address.match(/\d+$/)?.[0])===r.rowNumber-1&&num.formula.replace(/\s/g,"")===previous.address+"+1";
   const cells=Object.values(phys.cells);
   if(cells.some(c=>c.formula&&c.address!==quantity.address&&!(serialFormula&&c.address===num?.address)))return hold("unexpected formula");
   if(quantity.formula){
    if(!/^[A-Z]{1,3}[1-9]\d*(?:\s*\+\s*[A-Z]{1,3}[1-9]\d*)+$/.test(quantity.formula)||!r.components.length)return hold("unsupported quantity formula");
    const refs=quantity.formula.split("+").map(s=>s.trim());
    if(refs.length!==r.components.length||new Set(refs).size!==refs.length||r.components.some((c,j)=>refs[j]!==c.address||c.cell&&c.cell.value!=null&&(typeof c.cell.value!=="number"||!Number.isFinite(c.cell.value)||c.cell.value<0||!!c.cell.formula)))return hold("unsupported formula inputs");
    if(r.components.reduce((sum,c)=>sum+Number(c.cell?.value??0),0)!==r.quantity)return hold("quantity total mismatch");
   }
   const comps=new Set(r.components.map(c=>c.address));
   const additional=Object.entries(r.otherFields??{}).filter(([,c])=>c.value!=null&&c.value!==""&&!comps.has(c.address));if(additional.length)return hold("unclassified nonempty column");
   const attrs=Object.entries(r.fields).filter(([k,c])=>!c.hidden&&!["itemNumber","description","quantity","unit","missingDrawing"].includes(k)&&c.value!=null&&c.value!=="");
   const description=[r.description,...attrs.map(([k,c])=>(r.headers.find(x=>x.field===k)?.header??k)+": "+String(c.value))].join(" | ").trim().replace(/\s+/g," ");if(description.length>600||unsafe(r.description))return hold("invalid source description");
   const rawUnit=r.fields.unit?.value;const unit=rawUnit==null?(r.unit??""):String(rawUnit);
   const sourceQuantityText=String(quantity.value??r.quantity);
   const fields=[String(i+1),description,String(r.quantity),unit] as [string,string,string,string];
   const addresses=cells.filter(c=>!c.hidden).map(c=>c.address);const digest=createHash("sha256").update(JSON.stringify([r.headers,r.rowNumber,phys.cells,fields])).digest("hex");
   const fieldAddresses=[num?.address??"",[r.fields.description?.address,...attrs.map(([,c])=>c.address)].filter(Boolean).join(","),quantity.address,r.fields.unit?.address??""];
   rows.push({cells:fields,sourceQuantityText,originalDescription:r.description,technical:workbookTechnicalFields(r,digest),fieldAddresses,locator:{row:r.rowNumber,sheet:t.sheet,page:null,tableId:t.id,addresses},digest});
 }
 return rows;
}
