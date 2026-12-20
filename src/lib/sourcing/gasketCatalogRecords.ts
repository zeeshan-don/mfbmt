/** A structured record from a single SKU on an already-fetched catalog page.
 * This is not supplier qualification, availability, or authority to fetch any
 * URL from the page. Flat page text and search snippets are never inputs. */
export type GasketCatalogRecord = Readonly<{
  skuRecordKey:string;
  capabilityText:string;
  pressureMaxAsWritten:string|null;
}>;

const labels=[
  "SERIES","NPS","DN","PRESSURE CLASS","FACING","RING ID (IN)","RING OD (IN)","THICKNESS (IN)",
  "WINDING STRIP SHAPE","WINDING STRIP MATERIAL","FILLER","INNER RING DESIGNATION",
  "OUTER CENTERING RING DESIGNATION","STANDARD",
] as const;
type Label=typeof labels[number];
const primaryLabels=new Set<string>(labels);
const inchLabels=new Set<string>(["RING ID (IN)","RING OD (IN)","THICKNESS (IN)"]);
const maximumLabels=new Set<string>(["MAXIMUM PRESSURE","MAXIMUM PRESSURE (PSI)","PRESSURE MAX"]);
const rawText=new Set(["script","style","title","textarea","iframe","xmp","noembed","noframes","noscript"]);
const inert=new Set(["template","svg","math"]);
const knownContext=/^https?:\/\/schema\.org\/?$/i;
const skuPattern=/^[A-Z0-9][A-Z0-9./_-]{1,64}$/i;

const object=(value:unknown):Record<string,unknown>|null =>
  value!==null && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : null;
const string=(value:unknown):string|null => typeof value==="string" && /^[\x20-\x7E]{1,80}$/.test(value) && value.trim() ? value.trim() : null;
const labelOf=(value:unknown)=>string(value)?.toUpperCase().replace(/ +/g," ")??"";
const schemaType=(value:unknown,name:string):boolean => {
  const single=Array.isArray(value)&&value.length===1?value[0]:value;
  return single===name || single==="https://schema.org/"+name || single==="http://schema.org/"+name;
};

function scriptAttributes(tail:string):Map<string,string>|null {
  if(tail.length>4_096) return null;
  const values=new Map<string,string>();
  const attribute=/[\t\n\f\r ]+([a-zA-Z][a-zA-Z0-9_.:-]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\u0060]+)))?/y;
  while(attribute.lastIndex<tail.length) {
    if (/^\s*\/?\s*$/.test(tail.slice(attribute.lastIndex))) return values;
    const found=attribute.exec(tail);
    if(!found || values.has(found[1].toLowerCase())) return null;
    values.set(found[1].toLowerCase(),found[2]??found[3]??found[4]??"");
  }
  return values;
}

/** Narrow lexical scan for embedded LD only. Skip quoted HTML attributes,
 * comments, raw-text elements and inert subtrees rather than searching them
 * for script-looking text. A malformed/shortened document cannot publish. */
function embeddedJsonLd(html:string):string[]|null {
  if (!html || Buffer.byteLength(html,"utf8")>=390_000) return null;
  const blocks:string[]=[], inactive:string[]=[];
  const tag=/<(\/?)([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/iy;
  let cursor=0, openedDocument=false, closedDocument=false;
  while(cursor<html.length) {
    const open=html.indexOf("<",cursor);
    if(open<0) break;
    if (html.startsWith("<!--",open)) {
      const close=html.indexOf("-->",open+4);
      if(close<0) return null;
      cursor=close+3;
      continue;
    }
    if (/^<!doctype\s+html\s*>/i.test(html.slice(open,open+64))) {
      cursor=html.indexOf(">",open+1)+1;
      continue;
    }
    tag.lastIndex=open;
    const t=tag.exec(html);
    if(!t) {
      if (/^<(?:\/?[a-z]|[!?])/i.test(html.slice(open,open+4))) return null;
      cursor=open+1;
      continue;
    }
    cursor=tag.lastIndex;
    const name=t[2].toLowerCase();
    if(name==="plaintext") return null;
    if (t[1]) {
      if (name==="html") {
        if(!openedDocument || inactive.length || t[3].trim() || html.slice(cursor).trim()) return null;
        closedDocument=true;
        break;
      }
      if (inert.has(name) && inactive.pop()!==name) return null;
      continue;
    }
    if(name==="html"){if(openedDocument || inactive.length) return null;openedDocument=true;continue;}
    if (inert.has(name)) { inactive.push(name); continue; }
    if (!rawText.has(name)) continue;
    const end=new RegExp("</"+name+"[\\t\\n\\f\\r ]*>","ig");
    end.lastIndex=cursor;
    const close=end.exec(html);
    if(!close) return null;
    const contents=html.slice(cursor,close.index);
    cursor=end.lastIndex;
    if(name!=="script" || inactive.length) continue;
    // Script-data HTML escape states are not part of this narrowly supported
    // format; refuse rather than resynchronize near a possible false close.
    if(/<!--|<!\[CDATA\[|<script/i.test(contents)) return null;
    const attrs=scriptAttributes(t[3]);
    if(!attrs) return null;
    if (attrs.get("type")?.trim().toLowerCase()!=="application/ld+json") continue;
    if(attrs.has("src") || !contents.trim() || contents.length>96_000 || blocks.length>=16) return null;
    blocks.push(contents);
  }
  return closedDocument ? blocks : null;
}

/** JSON.parse accepts duplicate keys with last-value semantics. Validate the
 * member names in each object independently before trusting any property. */
function uniqueJsonMembers(raw:string) {
  const tokens=/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g;
  const scopes:Array<Set<string>|null>=[];
  const colon=/\s*:/y;
  for(const token of raw.matchAll(tokens)) {
    const lexeme=token[0];
    if(lexeme==="{") scopes.push(new Set());
    else if(lexeme==="[") scopes.push(null);
    else if(lexeme==="}" || lexeme==="]") scopes.pop();
    else {
      colon.lastIndex=token.index!+lexeme.length;
      if(!colon.test(raw)) continue;
      const own=scopes.at(-1);
      if(!own) return false;
      const key=JSON.parse(lexeme) as string;
      if(own.has(key)) return false;
      own.add(key);
    }
    if(scopes.length>20) return false;
  }
  return true;
}

function sameObservedHost(value:unknown,observedUrl?:string) {
  if(value===undefined) return true;
  if(typeof value!=="string" || !observedUrl) return false;
  try {
    const observed=new URL(observedUrl), declared=new URL(value,observed);
    const host=(u:URL)=>u.hostname.toLowerCase().replace(/^www\./,"");
    return /^https?:$/.test(observed.protocol) && declared.protocol===observed.protocol &&
      host(declared)===host(observed) && declared.port===observed.port && !declared.username && !declared.password;
  } catch { return false; }
}

function readProduct(node:Record<string,unknown>,skuRecordKey:string,observedUrl?:string):GasketCatalogRecord|null {
  if (!sameObservedHost(node.url,observedUrl) || !Array.isArray(node.additionalProperty) ||
      node.additionalProperty.length<labels.length || node.additionalProperty.length>labels.length+1) return null;
  const cells=new Map<Label,string>();
  let pressureMaxAsWritten:string|null=null;
  for(const item of node.additionalProperty) {
    const p=object(item);
    if(!p || !schemaType(p["@type"],"PropertyValue") ||
      Object.keys(p).some(key=>!["@type","name","value","unitText","unitCode"].includes(key))) return null;
    const name=labelOf(p.name), value=string(p.value);
    if(!value) return null;
    if(maximumLabels.has(name)) {
      if(pressureMaxAsWritten!==null || !/^~?(?:[1-9]\d{0,5}|[1-9]\d{0,2}(?:,\d{3}){1,2})\s+psi(?: max)?$/i.test(value) ||
         p.unitCode!==undefined || (p.unitText!==undefined && labelOf(p.unitText)!=="PSI")) return null;
      pressureMaxAsWritten=value;
      continue;
    }
    if(!primaryLabels.has(name) || cells.has(name as Label)) return null;
    if(inchLabels.has(name)) {
      if((p.unitText!==undefined && !/^(?:IN|INCH|INCHES)$/.test(labelOf(p.unitText))) ||
         (p.unitCode!==undefined && labelOf(p.unitCode)!=="INH")) return null;
    } else if(p.unitText!==undefined || p.unitCode!==undefined) return null;
    cells.set(name as Label,value);
  }
  if(cells.size!==labels.length || labels.some(label=>!cells.has(label))) return null;
  return {skuRecordKey,capabilityText:["SKU: "+skuRecordKey,...labels.map(label=>label+": "+cells.get(label))].join("\n"),pressureMaxAsWritten};
}

/** Supports complete standalone Product or fully explicit Product variants;
 * parent, related, or sibling values never fill gaps. Duplicate SKU mentions
 * are ambiguous even if only one mention has all of the required properties. */
export function extractGasketCatalogRecords(html:string,observedUrl?:string):GasketCatalogRecord[] {
  const scripts=embeddedJsonLd(html);
  if(!scripts?.length) return [];
  const seen=new Map<string,number>(), records:GasketCatalogRecord[]=[];
  let count=0, oversized=false;
  function walk(value:unknown,context:boolean,eligible:boolean,depth:number):void {
    if(oversized || value===null || typeof value!=="object") return;
    if(depth>16 || ++count>5_000){oversized=true;return;}
    if(Array.isArray(value)){for(const entry of value) walk(entry,context,eligible,depth+1);return;}
    const node=object(value)!;
    const declared=node["@context"];
    const active=declared===undefined ? context : typeof declared==="string" && knownContext.test(declared);
    const product=schemaType(node["@type"],"Product");
    const group=schemaType(node["@type"],"ProductGroup");
    const productMention=product || (Array.isArray(node["@type"]) && node["@type"].some(t=>schemaType(t,"Product")));
    if(productMention && typeof node.sku==="string" && skuPattern.test(node.sku.trim())) {
      const key=node.sku.trim().toUpperCase();
      seen.set(key,(seen.get(key)??0)+1);
      if(product && active && eligible && skuPattern.test(node.sku)) {
        const record=readProduct(node,node.sku,observedUrl);
        if(record) records.push(record);
      }
    }
    for(const [key,entry] of Object.entries(node)) {
      if(key==="@context") continue; // a remote context is never resolved
      walk(entry,active,eligible && ((key==="@graph"&&!product) || (key==="hasVariant"&&group)),depth+1);
    }
  }
  for(const script of scripts) {
    try {
      const value:unknown=JSON.parse(script);
      if(!uniqueJsonMembers(script)) return [];
      walk(value,false,true,0);
    } catch {return [];}
  }
  if(oversized || records.length>32) return [];
  return records.filter(record=>seen.get(record.skuRecordKey.toUpperCase())===1);
}
