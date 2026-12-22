/** Same-record capability for a jointly supplied mild-steel nut and bolt.
 * Written unitless pairs are opaque designations, not metric specifications.
 * This matcher creates no SKU, technical approval, quantity conversion or price. */
type Mark={kind:"WRITTEN_PAIR"|"METRIC",diameter:string,length:string};
const material=/(?:ms|mild[- ]steel)/;
const size=/(?:m([1-9]\d{0,2})\s*[x×]\s*([1-9]\d{0,3})\s*(?:mm|millimetres?|millimeters?)|([1-9]\d{0,2})\s*[x×]\s*([1-9]\d{0,3}))/;
const rule=(pattern:RegExp)=>new RegExp(pattern.source.replaceAll("@MS@",material.source).replaceAll("@SIZE@",size.source));
const compact=rule(/^@MS@\s+(?:nut\s*(?:&|\+|and)\s*bolt|bolt\s*(?:&|\+|and)\s*nut)(?:\s+(?:set|kit|bundle))?\s+@SIZE@$/);
const explicit=rule(/^@MS@\s+bolt(?:,\s*|\s+)(?:(?:size|designation)\s*[:=]?\s*)?@SIZE@(?:,\s*|\s+)(?:supplied\s+|sold\s+|bundled\s+)?with\s+(?:a\s+)?matching\s+@MS@\s+nut(?:\s+m([1-9]\d{0,2}))?(?:\s+as\s+a\s+set)?$/);
const ownedCatalogue=/(?:^|\s\|\s)our (?:current )?(?:product catalogue|catalogue|catalog|products|range)(?:\s+(?:includes?|lists?)\s+(?:the\s+)?(?:(?:trade|product)\s+)?(?:ranges?|products?|items?)(?:\s+below)?)?:?$/i;
const reference=/\b(?:for (?:technical )?reference only|manufacturer(?:'s)? reference|not (?:sold|supplied|stocked|available)|(?:do not|does not|don't|cannot) (?:sell|supply|stock)|sold separately|sold without nuts?)\b/i;
const sale=/^we\s+(?:supply|manufacture|distribute|sell|stock)\s+/i;
const note=/^(?:matching nut bundles? by request|companion nut supplied as a bundle option|available as a matched (?:set|bundle))$/i;
const code=/^[a-z]{1,8}[-_]?[a-z0-9-]{1,20}$/i;
const tidy=(s:string)=>s.normalize("NFC").trim().toLowerCase().replace(/[‐‑]/g,"-").replace(/\s+/g," ").replace(/\.$/,"");

function mark(m:RegExpExecArray, verbose:boolean):Mark|null {
 if(m[1]){
  if(verbose&&m[5]!==m[1])return null;
  return {kind:"METRIC",diameter:m[1],length:m[2]};
 }
 if(verbose&&m[5])return null; // Cannot map writing like “20X70” to an inferred M20.
 return {kind:"WRITTEN_PAIR",diameter:m[3],length:m[4]};
}
function parse(row:string):Mark|null {
 const a=compact.exec(row);
 if(a)return mark(a,false);
 const b=explicit.exec(row);
 return b?mark(b,true):null;
}

/** Accept a second sentence only when it is contact or catalogue metadata.
 * Never drop contrary product specifications by truncating at punctuation. */
export function boundedDirectSalesStatement(s:string):string|null {
 const [statement,...tail]=s.split(/[;!?]|\.(?=\s|$)/).map(v=>v.trim()).filter(Boolean);
 const metadata=/^(?:(?:manufacturer part number|part number|sku)\s*[:#]?\s+[a-z0-9][a-z0-9_-]{1,50}|e-?mail\s*:?\s+[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})$/i;
 return statement&&tail.every(v=>metadata.test(v))?statement:null;
}

export function compareExplicitOptionBundleWording(description:string,listing:string):boolean|null {
 if(description.length>240||/[\r\n]/.test(description))return null;
 const buyer=parse(tidy(description));
 if(!buyer)return null;
 let catalogue=false, fenced=false;
 for(const physical of listing.split(/\r?\n/)){
  if(physical.length>420){catalogue=false;fenced=true;continue;}
  let row=tidy(physical);
  if(reference.test(row)){catalogue=false;fenced=true;continue;}
  const direct=sale.test(row);
  if(ownedCatalogue.test(row)){catalogue=true;fenced=false;continue;}
  if(!direct&&!catalogue){if(row)fenced=true;continue;}
  if(direct&&fenced)continue;
  if(direct){
   catalogue=false;const claim=boundedDirectSalesStatement(row);if(!claim){fenced=true;continue;}
   row=claim.replace(sale,"").replace(/(?: industrial fasteners)? for sale$/i,"");
  }
  row=row.replace(/^(?:product|description)\s*:\s*/,"");
  const cells=row.split(/\s+\|\s+/);
  if(cells.length>1){
   if(cells.length>3||!code.test(cells[0])||!/[0-9]/.test(cells[0])){catalogue=false;fenced=true;continue;}
   if(cells.length===3&&!note.test(cells[2]))continue;
   row=cells[1];
  }
  const seller=parse(row);
  // A single affirmative sales statement may enumerate multiple complete products.
  // Match only a complete standalone bundle phrase, never join component descriptions.
  if(direct&&!seller&&!/\b(?:except|excluding|without|not|instead|only)\b/i.test(row)){
   const marks=[...row.matchAll(/\s+and\s+/g)];
   if(marks.length>0&&marks.length<=6){
    const starts=[0,...marks.map(m=>m.index!+m[0].length)],ends=[...marks.map(m=>m.index!),row.length];
    for(const a of starts)for(const z of ends)if(z>a){
     const item=parse(row.slice(a,z));
     if(item&&item.kind===buyer.kind&&item.diameter===buyer.diameter&&item.length===buyer.length)return true;
    }
   }
  }
  // Only contiguous catalogue records inherit their own section header.
  // An unlabelled heading, prose or blank closes the section, even if an older
  // seller statement was valid. A separate direct statement stands on its own.
  if(!seller&&cells.length===1){catalogue=false;fenced=true;}
  if(seller&&seller.kind===buyer.kind&&seller.diameter===buyer.diameter&&seller.length===buyer.length)return true;
 }
 return false;
}
