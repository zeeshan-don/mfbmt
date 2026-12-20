export type RequisitionAppendixSpan = { from: number; to: number };
export type RequisitionAppendixEvidence = RequisitionAppendixSpan & { row: number; basis: "exact_product_size_class" };

export type RequisitionGasketSection = Readonly<{
  product: Readonly<{
    seriesLabel:string; npsInLiteral:string; dnLiteral:string; pressureClassExact:string;
    facing:"RF"|"FF"|"RTJ"; pressureMaxAsWritten:string|null;
  }>;
  ringDimensions: Readonly<{idIn:string;odIn:string;thicknessIn:string}>;
  construction: Readonly<{
    windingStrip:Readonly<{shapeLiteral:string;materialLiteral:string}>;
    fillerLiteral:string; innerRingDesignation:"IR"; outerCenteringRingDesignation:"SG/IR"; standardLiteral:string;
  }>;
  raw: Readonly<{heading:string;dimensions:string;rings:string;construction:string}>;
}>;

/** Normalizes explicitly stated decimals without a lossy numeric round trip. */
export function canonicalRequisitionDecimal(s:string):string|null {
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  const [whole, fraction=""]=s.split(".");
  const start=whole.replace(/^0+(?=\d)/,"");
  const tail=fraction.replace(/0+$/,"");
  return tail ? start+"."+tail : start;
}


const heading = /^(\d+(?:\s+\d+\/\d+|\/\d+)?)\s*["″]\s*#(\d+(?:\/\d+)?)\s+([a-z][a-z0-9 -]{2,72})$/i;
const item = /^([a-z][a-z0-9 ,\-]{2,73}),\s*(\d+(?:\s+\d+\/\d+|\/\d+)?)\s*(?:in(?:ch)?|["″])\s*,\s*#(\d+(?:\/\d+)?)~?$/i;
const dimensions = /^NPS\s*\/\s*Class\s*:[ \t\u00a0\u2022\ufffd]*(\d+(?:\s+\d+\/\d+|\/\d+)?)\s*["″]\s*\(DN\s+\d+\)\s*,\s*Class\s+(\d+(?:\/\d+)?)(?=\s|$)/i;

const signature = (product:string,size:string,rating:string) =>
  [product.toLowerCase().trim().replace(/^gasket,\s*([a-z0-9-]+)$/, "$1 gasket").replace(/\s+/g, " "), size.replace(/\s+/g," "), rating].join("|");

export function bindRequisitionAppendix(lines: readonly string[], at: number, rows: readonly {rowNumber:number; cells:readonly string[]}[]) {
  const sections = new Map<string, Array<{from:number;to:number;text:string|null}>>();
  const next = (i:number) => lines.findIndex((line,n)=>n>i && Boolean(line));
  for(let i=at;i<lines.length;i++){
    const h=heading.exec(lines[i]); if(!h) continue;
    const [,size,rating,product]=h;
    const dims=next(i), ring=dims<0?-1:next(dims), make=ring<0?-1:next(ring);
    const key=signature(product,size,rating);
    const chk=dims<0 ? null : dimensions.exec(lines[dims]);
    const matching = chk&&signature(product,chk[1],chk[2])===key;
    const rangeSafe=make>ring&&make-i<=10;
    const valid = rangeSafe&&matching&&/^Ring Diameters:\s*\S/i.test(lines[ring])&&/^Construction:\s*\S/i.test(lines[make]);
    const candidates=sections.get(key)??[];
    candidates.push({from:i+1,to:valid?make+1:i+1,text:valid?[lines[i],lines[dims],lines[ring],lines[make]].join("\n"):null});
    sections.set(key,candidates);
  }
  const keys=rows.map(r=>{const m=item.exec(r.cells[5]);return m?signature(m[1],m[2],m[3]):null;});
  const notes=new Map<number,string>(), technicalAppendix:RequisitionAppendixEvidence[]=[];
  for(const [i,key] of keys.entries()){
    if(!key||keys.indexOf(key)!==keys.lastIndexOf(key))continue;
    const blocks=sections.get(key); if(blocks?.length!==1 || !blocks[0].text)continue;
    const {rowNumber}=rows[i], {from,to,text}=blocks[0];
    notes.set(rowNumber,text);
    technicalAppendix.push({row:rowNumber,from,to,basis:"exact_product_size_class"});
  }
  return {notes,technicalAppendix};
}

/*
 * This is a closed proof, not the tolerant appendix reader above. To resolve
 * the appendix scope, every nonblank tail line must belong to a typed
 * technical section or to the small noncommercial closing grammar below.
 * Recognizing its heading or a subset of the rows is never sufficient.
 */
const completeDimensions = /^NPS\s*\/\s*Class\s*:\s*(\d+(?:\s+\d+\/\d+|\/\d+)?)\s*"\s*\(DN\s+([1-9]\d{0,3})\)\s*,\s*Class\s+([1-9]\d{1,3}(?:\/[1-9]\d{1,3})?)\s+(RF|FF|RTJ)(?:\s+\((~?[1-9]\d{0,2}(?:,\d{3})*\s*psi\s+max)\))?\.?$/i;
const ringDiameters = /^Ring Diameters:\s*(\d{1,3}(?:\.\d{1,5})?)\s*(?:"|in)\s+ID\s*\/\s*(\d{1,3}(?:\.\d{1,5})?)\s*(?:"|in)\s+OD\s*\((\d{1,3}(?:\.\d{1,5})?)\s*(?:"|in)\s+thk\)\.?$/i;
// Typed spiral-wound gasket construction: free-form continuations, buying
// instructions and unseen component combinations stay held, not discarded.
const construction = /^Construction:\s*([VW][ -]shaped)\s+((?:304L?|316L?|321|347)\s+(?:SS|stainless steel))\s+strip\s+with\s+(flexible graphite|PTFE)\s+filler,\s+inner ring\s+\((IR)\),?\s+and\s+outer centering ring\s+\((SG\/IR)\)\s+per\s+(ASME\s+B16\.20)\.?$/i;
const closing = /^(?:sincerely|(?:best|kind|warm)\s+regards|regards|thank you|thanks)(?:[,.!])?$/i;
const closingRole = /^(?:sales|procurement|purchasing)(?:\s+team)?$/i;

const positiveSize = (literal:string) => {
  const parts = /^(?:(0|[1-9]\d{0,2})(?:\s+([1-9]\d?)\/([1-9]\d?))?|([1-9]\d?)\/([1-9]\d?))$/.exec(literal);
  if (!parts) return null;
  const [,whole,n,d,nOnly,dOnly]=parts;
  const denom=Number(d??dOnly??1), num=Number(n??nOnly??0);
  return num<denom && (Number(whole??0)+num/denom)>0 ? Number(whole??0)+num/denom : null;
};


type PhysicalLine = {text:string; n:number};
function readTechnicalField(lines:readonly PhysicalLine[], start:number, prefix:RegExp, full:RegExp) {
  if (!prefix.test(lines[start]?.text??"")) return null;
  let joined="";
  const boundary=(line:PhysicalLine)=>heading.test(line.text) ||
    /^(?:NPS|Ring Diameters|Construction)\b/i.test(line.text);
  for (let i=start; i<lines.length && i<start+3; i++) {
    const line=lines[i];
    if (i>start && (line.n!==lines[i-1].n+1 || boundary(line))) return null;
    joined+=(i===start?"":" ")+line.text;
    const fields=full.exec(joined);
    const next=lines[i+1];
    if (fields && (!next || next.n!==line.n+1 || boundary(next)))
      return {end:i+1,fields,joined,original:lines.slice(start,i+1).map(l=>l.text).join("\n")};
  }
  return null;
}

export function proveClosedRequisitionAppendix(
  lines: readonly string[], at:number, rows:readonly {rowNumber:number; cells:readonly string[]}[],
) {
  if (!rows.length) return null;
  const keys=rows.map(row=>{
    const m=item.exec(row.cells[5]);
    return m ? signature(m[1],m[2],m[3]) : null;
  });
  if (keys.some(key=>!key) || new Set(keys).size!==keys.length) return null;
  const tail=lines.slice(at).flatMap((text,index)=>text?[{text,n:at+index+1}]:[]);
  const closingAt=tail.findIndex(line=>closing.test(line.text));
  const content=closingAt<0?tail:tail.slice(0,closingAt);
  if (closingAt>=0) {
    const suffix=tail.slice(closingAt+1);
    if (suffix.length>1 || (suffix.length===1 && !closingRole.test(suffix[0].text))) return null;
  }

  const sizes=new Set<number>(), dns=new Set<number>();
  const notes=new Map<number,string>(), technicalAppendix:RequisitionAppendixEvidence[]=[];
  const technicalRequirements=new Map<number,RequisitionGasketSection>();
  const reference:Array<RequisitionAppendixSpan & {constructionKey:string}>=[];
  const orderedConstructionKeys=new Set<string>();
  for (let k=0; k<content.length;) {
    const label=content[k++];
    const h=heading.exec(label.text);
    if (!h || !label.text.includes('"') || !/\bgasket$/i.test(h[3]) || !h[3].includes(" ")) return null;
    const d=readTechnicalField(content,k,/^NPS\s*\/\s*Class\s*:/i,completeDimensions);
    const r=d && readTechnicalField(content,d.end,/^Ring Diameters:/i,ringDiameters);
    const make=r && readTechnicalField(content,r.end,/^Construction:/i,construction);
    if (!d || !r || !make || !(Number(r.fields[1])>0 && Number(r.fields[1])<Number(r.fields[2]) && Number(r.fields[3])>0)) return null;
    k=make.end;
    const [,size,rating,product]=h, [,statedSize,statedDn,statedRating,facing]=d.fields;
    const key=signature(product,size,rating), nps=positiveSize(size), dn=Number(statedDn);
    if (nps===null || key!==signature(product,statedSize,statedRating) ||
        sizes.has(nps) || dns.has(dn)) return null;
    sizes.add(nps);
    dns.add(dn);
    const span={from:label.n,to:content[k-1].n};
    // An unrequested size is reference-only only within the same product,
    // rating/facing and construction already proven for actual order rows.
    const constructionKey=[signature(product,"",rating),facing,make.joined].join("|").toLowerCase().replace(/\s+/g," ");
    const match=keys.indexOf(key);
    if (match>=0) {
      if (match!==notes.size) return null;
      const {rowNumber}=rows[match];
      notes.set(rowNumber,[label.text,d.original,r.original,make.original].join("\n"));
      const [,shape,stripMaterial,filler,,,standard]=make.fields;
      const idIn=canonicalRequisitionDecimal(r.fields[1]), odIn=canonicalRequisitionDecimal(r.fields[2]),
        thicknessIn=canonicalRequisitionDecimal(r.fields[3]);
      const classFacing=facing.toUpperCase();
      if (!idIn || !odIn || !thicknessIn || (classFacing!=="RF" && classFacing!=="FF" && classFacing!=="RTJ")) return null;
      technicalRequirements.set(rowNumber,{
        product:{seriesLabel:product.trim().replace(/\s+/g," "),npsInLiteral:size.replace(/\s+/g," "),
          dnLiteral:statedDn,pressureClassExact:rating,facing:classFacing,pressureMaxAsWritten:d.fields[5]?.trim()??null},
        ringDimensions:{idIn,odIn,thicknessIn},
        construction:{windingStrip:{shapeLiteral:shape,materialLiteral:stripMaterial},fillerLiteral:filler,
          innerRingDesignation:"IR",outerCenteringRingDesignation:"SG/IR",standardLiteral:standard},
        raw:{heading:label.text,dimensions:d.original,rings:r.original,construction:make.original},
      });

      technicalAppendix.push({row:rowNumber,...span,basis:"exact_product_size_class"});
      orderedConstructionKeys.add(constructionKey);
    } else {
      reference.push({...span,constructionKey});
    }
  }
  if (notes.size!==rows.length || reference.some(section=>!orderedConstructionKeys.has(section.constructionKey))) return null;
  return {notes,technicalAppendix,technicalRequirements,referenceAppendix:reference.map(({from,to})=>({from,to}))};
}
