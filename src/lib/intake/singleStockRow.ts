import { procurementUnit } from "../catalog/procurementUnits";
import type { ExtractedTable } from "./documents-core";

// No supplier identity, part-number role or price is inferred from bare codes.
// This recovers a reviewable row; headerless amounts never authorize outreach.
export const stockAndPriceRequest = (line:string) =>
  /^(?:can you |could you )?(?:please |kindly )?(?:check|confirm|advise(?: on)?)\s+(?:the\s+)?(?:stock\s+)?availability\b[^!?;\n]{0,100}\band\s+(?:please |kindly )?(?:share|provide|send|submit|quote)\s+(?:us\s+)?(?:your\s+)?(?:best\s+)?(?:price|offer|quotation|quote)\s*[.!?]?$/i.test(line.trim()) &&
  !/\b(?:not|no|never|cannot|if|unless|instead|without|except|revis\w*|previous|our offer|example|sample only)\b/i.test(line);

export function singleStockRow(body:string) {
  if(body.length>16000 || /(?:^\s*>|^\s*(?:from:|sent:|subject:|on .+wrote:|[-_ ]*forwarded message)|\b(?:disregard|cancelled|canceled|reference only|do not quote|example only|alternative)\b)/im.test(body))return null;
  const lines=body.replace(/\r\n?/g,"\n").split("\n").map(s=>s.trim());
  const asks=lines.flatMap((s,i)=>stockAndPriceRequest(s)?[i]:[]);
  if(asks.length!==1)return null;
  const a=asks[0];
  if(lines.slice(0,a).some(s=>s&&!/^(?:dear|hi|hello)\s+[\p{L} .'-]{1,55}[,!.]?$/iu.test(s)))return null;
  let i=a+1;while(i<lines.length&&!lines[i])i++;
  const desc=lines[i]??"";
  if(desc.length>200 || !/\p{L}{2,}[ -]+\p{L}{2,}/u.test(desc) || /(?:https?:|[#@=]|\b(?:total|price|cost|example|quantity|currency|kg|PCS)\b)/i.test(desc))return null;
  let k=i+1;const refs:string[]=[];
  while(k<lines.length&&/^\d{6,16}$/.test(lines[k])&&refs.length<3)refs.push(lines[k++]);
  if(!refs.length || new Set(refs).size!==refs.length)return null;
  const u=lines[k]??"", q=lines[k+1]??"";
  if(!/^[a-z]{2,8}$/i.test(u)||!procurementUnit(u)||!/^[1-9]\d{0,3}$/.test(q))return null;
  let j=k+2;if(lines[j]?.trim())return null;
  while(j<lines.length&&!lines[j])j++;
  if(j<lines.length&&!/^(?:(?:best|kind|warm)\s+regards|regards|thanks|thank you)[!.,: ]*$/i.test(lines[j]))return null;
  if(lines.slice(j+1).some(s=>stockAndPriceRequest(s)||/^\d{1,12}$/.test(s)||/\b(?:please|kindly|also quote|additional item|instead|alternative|ship to|deliver to|need|require|total|supply|offer)\b/i.test(s)))return null;
  const table:ExtractedTable={id:"email-body:single-stock:1",source:"Email body",sheet:null,page:null,slide:null,units:[],confidence:"HIGH",header:["Description","Additional details","Unit","Quantity"],rows:[{rowNumber:i+1,cells:[desc,refs.join(" / "),u,q]}]};
  return {kind:"verified" as const,table,spans:[{from:i+1,to:k+2}],unresolvedContext:"The source has no column headings for its numeric references and amount. Confirm their roles before supplier outreach."};
}
