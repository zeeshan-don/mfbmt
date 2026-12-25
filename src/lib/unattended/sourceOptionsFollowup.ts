// Deliberately limited to a single, nonbinding clarification round. A supplier
// is never told another vendor quoted a price, nor promised an order or volume.
export function optionFollowupText(rows:unknown,members:readonly {lineNo:number;lineId:string;requestedQuantity:number}[]){
 if(!Array.isArray(rows)||rows.length>150)return null;
 const issues=new Map<number,Set<string>>();
 for(const data of rows){
  if(!data||typeof data!=="object"||data.commerciallyUsable!==false||!members.some(m=>m.lineNo===data.lineNo&&m.lineId===data.lineId))continue;
  const reasons=new Set<string>();
  if(data.quantityStatus==="MOQ_EXCEEDS_REQUEST"||(typeof data.moq==="number"&&data.quantityStatus!=="DIFFERENT_OR_UNSPECIFIED"&&members.some(m=>m.lineId===data.lineId&&data.moq>m.requestedQuantity)))reasons.add("can you quote the requested quantity without the higher minimum?");
  if(data.quantityStatus==="NO_AVAILABILITY")reasons.add("when do you expect to be able to supply the requested quantity?");
  else if(data.quantityStatus==="AVAILABILITY_UNCONFIRMED")reasons.add("please confirm the available quantity and delivery time.");
  else if(data.quantityStatus==="PARTIAL_AVAILABILITY"||(typeof data.availableQty==="number"&&data.quotedUnit&&data.quantityStatus!=="DIFFERENT_OR_UNSPECIFIED"&&members.some(m=>m.lineId===data.lineId&&data.availableQty<m.requestedQuantity)))reasons.add("what quantity can you deliver now, and when can the balance be supplied?");
  if(data.quantityStatus==="DIFFERENT_OR_UNSPECIFIED")reasons.add("please state the quoted quantity, unit and corresponding unit price for the original request.");
  if(data.specification==="ALTERNATIVE_OR_UNSPECIFIED")reasons.add("please describe any differences and price the requested specification separately if available.");
  if(!data.currency||!data.unitPrice)reasons.add("please state the unit price and currency.");
  for(const r of reasons){const s=issues.get(data.lineNo)??new Set<string>();s.add(r);issues.set(data.lineNo,s);}
 }
 if(!issues.size)return null;
 return ["Dear Sales Team,","Thank you for the options. Before we compare them, please confirm:",
 ...[...issues.entries()].sort((a,b)=>a[0]-b[0]).map(([n,r])=>"Line "+n+": "+[...r].join(" ")),
 "Please include your best available terms, validity and lead time. This is a nonbinding request, not an order or agreement to any deviation.","Thank you,\nProcurement"].join("\n\n");
}

