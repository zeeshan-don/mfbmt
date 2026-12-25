import { verifyBodySchedule } from "../intake/bodyScheduleProof";
import { scopeRetainedCustomerEmail } from "../email/inboundBody";

const signoff=/^(?:thanks(?:\s*(?:&|and)\s*regards)?|thank you|(?:best|kind) regards)[,.!]*$/i;
const greeting=/^(?:dear|hello|hi)\s*(?:sales\s+team|team|sir|madam)?[,!.]?$/i;
// Minor typing mistakes in a short price solicitation are harmless. Do not
// generalize the spelling tolerance to product text, quantities or terms.
function priceWord(word:string){
 const canonical=word.toLowerCase().replace(/[^a-z]/g,"");
 if(["u","us","ur","your","our","the","a","best","competitive","lowest","price","prices","pricing","quote","quotation","most"].includes(canonical))return true;
 if(canonical.length<3||canonical.length>5)return false;
 const variants=[canonical,...[...canonical].map((_,i)=>canonical.slice(0,i)+canonical.slice(i+1))];
 return variants.some(s=>s==="best"||[...s].some((_,i)=>i+1<s.length&&s.slice(0,i)+s[i+1]+s[i]+s.slice(i+2)==="best"));
}
function opening(s:string){
 if(greeting.test(s)||/^(?:description|quantity|unit)$/i.test(s))return true;
 if(/^(?:please|kindly)\s+(?:quote|price)(?:\s+(?:the\s+)?(?:following|below|these)(?:\s+(?:items?|products?))?)?[.!:]?$/i.test(s))return true;
 const match=/^(?:please|kindly)\s+(?:quote|provide|send)\s+([a-z ]{1,60}?)\s+for\s+(?:the\s+)?(?:following|below|these)\s+(?:items?|products?)[.!:]?$/i.exec(s);
 return !!match&&match[1].trim().split(/\s+/).every(priceWord);
}
function contactFooter(lines:string[]){
 if(!lines.length||lines.every(v=>signoff.test(v)))return true;
 if(!signoff.test(lines[0])||lines.length>14)return false;
 const phone=/^\+?[\d\s().,|/+\-]{6,80}$/;
 const mail=/^[A-Z\d._%+\-]+@[A-Z\d.\-]+\.[A-Z]{2,}$/i;
 const site=/^(?:https?:\/\/|www\.)[A-Z\d.-]+\.[A-Z]{2,}\/?$/i;
 return lines.slice(1).every((line,idx)=>{
  if(signoff.test(line))return true;
  // Only recognized contact fields may follow a signature; postscript terms
  // are not silently removed. No user-supplied URL is followed or forwarded.
  const contact=/^(?:tel(?:ephone)?|mob(?:ile)?|fax|web(?:site)?|e-?mail)\s*:\s*(.+)$/i.exec(line);
  if(contact){
   const tokens=contact[1].replace(/<mailto:([^>]+)>|<(https?:\/\/[^>]+)>/gi,(_,a,b)=>a??b).trim().split(/\s+/);
   return phone.test(contact[1])||tokens.every(t=>mail.test(t))||tokens.every(t=>site.test(t));
  }
  if(/^(?:purchas(?:e|ing)|procurement|sales)\s+(?:dept\.?|department|officer|team)$/i.test(line))return true;
  return idx===0&&/^[\p{L}][\p{L} .']{1,50}\s*[-:]\s*\+?[0-9 ()-]{6,22}$/u.test(line);
 });
}
export function hasNonbindingBodyTerms(body:string,subject:string|null|undefined,nativeTables:string|null){
 if(nativeTables||/[\r\n]|\b(?:EXW|FOB|DDP|delivery|deliver by|urgent|currency|packaging|certificate|MTC|AED|USD|EUR|revised|cancel)\b/i.test(subject??""))return false;
 const scoped=scopeRetainedCustomerEmail(body,subject);
 if(scoped.hasHistoricalBody||scoped.ambiguousHtml)return false;
 const proof=verifyBodySchedule(scoped.body);
 if(proof.kind!=="verified"||!proof.spans.length||proof.unresolvedContext||proof.technicalAppendix?.length||proof.technicalRequirements?.size)return false;
 const numbered=proof.table.id==="email-body:compact-numbered:1"&&proof.table.header.join("|")==="Line|Description|Quantity|Unit";
 if(!numbered&&!/^description\|quantity\|unit$/i.test(proof.table.header.join("|")))return false;
 const lines=scoped.body.split(/\r?\n/);
 const first=proof.spans[0].from-1,last=proof.spans.at(-1)!.to;
 return lines.slice(0,first).map(x=>x.trim()).filter(Boolean).every(opening)&&contactFooter(lines.slice(last).map(x=>x.trim()).filter(Boolean));
}

