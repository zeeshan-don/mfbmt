export const buyerOfficeCover=/^(?:(?:dear (?:team|sir)|hello|hi)[,.!\s]+)?(?:please|kindly)\s+(?:quote(?:\s+us)?|provide (?:a|your) quotation for)\s+(?:the |all |all the )?(?:items|products|lines)\s+(?:in|on|from)\s+(?:the |our )?attached (?:spreadsheet|worksheet|workbook|file|table|pdf|boq)[.!\s]*$/i;
export const buyerDemandHeaderRole=(s:string)=>{const x=s.trim().toLowerCase();return /^(?:line|item)(?: (?:no\.?|number|#))?$/.test(x)?"line":/^(?:description|item description|product description|material description)$/.test(x)?"description":/^(?:qty\.?|quantity|requested quantity)$/.test(x)?"qty":/^(?:unit|uom|unit of measure)$/.test(x)?"unit":null;};
export const standaloneBuyerOfficeCover=/^(?:(?:dear (?:team|sir)|hello|hi)[,.!\s]+)?(?:please|kindly)\s+quote(?:\s+us)?\s+(?:the |our )?attached\s+(?:schedule|spreadsheet|worksheet|workbook|table|pdf|boq)[.!\s]*$/i;
// A bounded neutral buyer deadline clause is context, not another product row.
// It says nothing about stock or supplier lead time. Conditional/business-day
// wording or additional clauses have no deterministic authority here.
export function authoredNeutralDeliveryWindow(body:string){
 const m=/^(?:(?:dear (?:sir|madam|team|all)|hello|hi)[,.!\s]+)?(?:i|we)\s+(?:need|require)\s+(?:the|these|all the|all these)\s+(?:items|products|lines|materials)\s+(?:(urgently)\s+)?((?:in|within)\s+([1-9]\d{0,2})\s+(?:calendar\s+)?days)[.!]\s*(?:please|kindly)\s+(?:quote(?:\s+us)?|provide (?:a|your) quotation)[.!?\s]*$/i.exec(body.trim());
 if(!m||Number(m[3])>365)return null;return {phrase:m[2],days:Number(m[3]),urgent:!!m[1]};
}
// A neutral standalone cover can refer to the only current original workbook.
// No body products, instructions, price values, earlier/revised offers or quoted
// history are accepted. Classification, byte inspection and grants are separate.
export function soleBuyerWorkbookCover(src:{body:string;subject?:string;hasQuotedHistory?:boolean;allowDocumentProcessing?:boolean;attachments?:readonly {mediaType:string}[]}){
 return src.allowDocumentProcessing===true&&src.hasQuotedHistory!==true&&src.attachments?.length===1&&src.attachments[0].mediaType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&
  !/\b(?:purchase\s*order|po(?:\s*(?:number|no)|[-#:\s]+\d+)|order\s*confirmation|invoice|delivery\s*(?:note|order)|packing\s*list|goods\s*received|(?:supplier|previous|prior|old|revised|our|final)\s+(?:quote|quotation|offer)|reference|sample|catalog(?:ue)?)\b/i.test((src.subject??"").replace(/[_-]+/g," "))&&
  (/^(?:(?:dear (?:sir|madam|team|all)|hello|hi)[,.!\s]+)?(?:please|kindly)\s+quote(?:\s+us)?\s+(?:(?:the\s+)?following\s+|the\s+)(?:items|products|lines)(?:\s+at\s+(?:your|the)\s+best\s+price)?[.!\s]*$/i.test(src.body.trim())||!!authoredNeutralDeliveryWindow(src.body));
}
// Delimiter-aware negative evidence for neutral-cover attachment scope; this
// does not itself authorize reading or prove demand.
export const standaloneBuyerOriginalFilenameAllowed=(filename:string)=>!/(?:^|[^a-z0-9])(?:reference|old|previous|prior|sample|quotation|quote|offer|invoice|price|purchase[ _-]+order|po|catalog(?:ue)?)(?=[^a-z0-9]|$)/i.test(filename);
// A generic heading may be considered for removal only for an exact, current
// request for all items in one original PDF. This does not grant processor or
// document authority; the caller must separately verify the retained original.
export function isolatedBuyerPdfHeadingPermitted(src:{body:string;subject?:string;hasQuotedHistory:boolean;allowDocumentProcessing:boolean;attachments:readonly {mediaType:string}[]},filename:string){
 return src.allowDocumentProcessing&&!src.hasQuotedHistory&&!/\b(?:purchase\s*order|po(?:\s*(?:number|no)|[-#:\s]+\d+)|order\s*confirmation|invoice|delivery\s*(?:note|order)|packing\s*list|goods\s*received|(?:supplier|previous|revised|our|final)\s+(?:quote|quotation|offer))\b/i.test(src.subject??"")&&src.attachments.length===1&&src.attachments[0].mediaType==="application/pdf"&&
  /\.pdf$/i.test(filename)&&!/(?:^|[^a-z0-9])(?:reference|old|previous|sample|quotation|quote|offer|invoice|price|purchase[ _-]*order|po|order|catalog(?:ue)?)(?:[^a-z0-9]|$)/i.test(filename)&&
  (buyerOfficeCover.test(src.body.trim())||standaloneBuyerOfficeCover.test(src.body.trim()));
}
