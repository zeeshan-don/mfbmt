export type RequisitionAppendixEvidence = { row: number; from: number; to: number; basis: "exact_product_size_class" };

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
