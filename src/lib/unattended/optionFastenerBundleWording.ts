/** Same-record capability for a jointly supplied mild-steel nut and bolt.
 * Written unitless pairs are opaque designations, not metric specifications.
 * This matcher creates no SKU, technical approval, quantity conversion or price. */
type Mark={kind:"WRITTEN_PAIR"|"METRIC",diameter:string,length:string};
const material=/(?:ms|mild[- ]steel)/;
const size=/(?:m([1-9]\d{0,2})\s*[x×]\s*([1-9]\d{0,3})\s*(?:mm|millimetres?|millimeters?)|([1-9]\d{0,2})\s*[x×]\s*([1-9]\d{0,3}))/;
const rule=(pattern:RegExp)=>new RegExp(pattern.source.replaceAll("@MS@",material.source).replaceAll("@SIZE@",size.source));
const compact=rule(/^@MS@\s+(?:nut\s*(?:&|\+|and)\s*bolt|bolt\s*(?:&|\+|and)\s*nut)(?:\s+(?:set|kit|bundle))?\s+@SIZE@$/);
const explicit=rule(/^@MS@\s+bolt(?:,\s*|\s+)(?:(?:size|designation)\s*[:=]?\s*)?@SIZE@(?:,\s*|\s+)(?:supplied\s+|sold\s+|bundled\s+)?with\s+(?:a\s+)?matching\s+@MS@\s+nut(?:\s+m([1-9]\d{0,2}))?(?:\s+as\s+a\s+set)?$/);
const ownedCatalogue=/\bour (?:current )?(?:product catalogue|catalogue|catalog|products|range)\b/i;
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

export function compareExplicitOptionBundleWording(description:string,listing:string):boolean|null {
 if(description.length>240||/[\r\n]/.test(description))return null;
 const buyer=parse(tidy(description));
 if(!buyer)return null;
 let catalogue=false;
 for(const physical of listing.split(/\r?\n/)){
  if(physical.length>420)continue;
  let row=tidy(physical);
  if(reference.test(row)){catalogue=false;continue;}
  const direct=sale.test(row);
  if(ownedCatalogue.test(row)){catalogue=true;continue;}
  if(!direct&&!catalogue)continue;
  if(direct)row=row.replace(sale,"");
  row=row.replace(/^(?:product|description)\s*:\s*/,"");
  const cells=row.split(/\s+\|\s+/);
  if(cells.length>1){
   if(cells.length>3||!code.test(cells[0])||(cells.length===3&&!note.test(cells[2])))continue;
   row=cells[1];
  }
  const seller=parse(row);
  if(seller&&seller.kind===buyer.kind&&seller.diameter===buyer.diameter&&seller.length===buyer.length)return true;
 }
 return false;
}
