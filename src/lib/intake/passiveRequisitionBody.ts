import { requisitionGrid } from "./requisitionGrid";

/**
 * Administrative scope only. The commercial binder must continue using the
 * untouched original body and its existing stricter requisition proof.
 * Every blanked line is a typed non-order wrapper; physical source row and
 * appendix addresses are never shifted. Unknown text is not dropped.
 */
export function provePassiveRequisitionBody(body:string) {
  const strict=requisitionGrid(body);
  if(strict.kind!=="verified") return null;
  if(strict.referenceAppendix && strict.technicalRequirements) return strict;
  const lines=body.replace(/\r\n?/g,"\n").split("\n");
  const visible=lines.flatMap((line,i)=>line.trim()?[{i,text:line.trim().replace(/\s+/g," ")}]:[]);
  const greeting=visible[0], author=visible[1];
  if(!greeting || !author || !/^Dear (?:(?:Sales|Procurement|Purchasing) )?Team,$/i.test(greeting.text)) return null;
  const intro=/^Hope my email finds you well[.!] My name is ([\p{L}][\p{L}'\u2019.-]{0,30}(?: [\p{L}][\p{L}'\u2019.-]{0,30}){0,4}), (?:Procurement|Purchasing|Sales) (?:Specialist|Officer|Coordinator|Manager) at ([\p{L}][\p{L}\d .&"'\u2018\u2019\u201c\u201d-]{2,74})[.!]$/iu.exec(author.text);
  if(!intro) return null;
  const footerAt=visible.findIndex(line=>/^(?:sincerely|(?:kind|best|warm) regards),?$/i.test(line.text));
  if(footerAt<3) return null;
  const footer=visible.slice(footerAt+1);
  const canonical=(s:string)=>s.normalize("NFKC").replace(/["'\u2018\u2019\u201c\u201d]/g,"").trim().toLowerCase();
  const sortedName=(s:string)=>canonical(s).split(" ").sort().join(" ");
  const changesOrder=/\b(?:quote|quotation|supply|include|exclude|add|order|quantity|additional|demand|instead|substitute|replace|price|amount|pack|datasheets?|cancel|ship|request|requirement|delivery|units?)\b|\b\d+\s*(?:ea|pcs?|sets?|kg|mm)\b/i;
  if(footer.length<7 || footer.length>12 ||
     (canonical(footer[0].text)!==canonical(intro[1]) && (!/^\p{L}[\p{L}.-]{0,30}(?: \p{L}[\p{L}.-]{0,30}){1,4}$/u.test(footer[0].text) || canonical(footer[0].text).split(" ")[0]!==canonical(intro[1]))) ||
     !/^(?:Sales|Procurement|Purchasing)(?: Team)?$/i.test(footer[1].text) ||
     sortedName(footer[2].text)!==sortedName(intro[2]) || changesOrder.test(intro[2])) return null;

  // A compact typed signature may carry address and a standard sender-safety
  // notice, not arbitrary text after its signoff or directives in an address.
  const phone=/^(?:O|M|T): \+[0-9](?:[0-9() -]{5,22})[0-9]$/i;
  const addressWords="(?:[\\p{Lu}][\\p{L}'\\u2019.-]{1,32}|\\d{1,6})";
  const streetUnit="(?:av\\.|ave\\.|st\\.|rd\\.|blvd\\.|no\\.)";
  const address=new RegExp("^A: "+addressWords+"(?: "+addressWords+"){0,4} "+streetUnit+" [1-9]\\d{0,5}$","u");
  const locality=new RegExp("^"+addressWords+"(?: "+addressWords+"){0,3}, \\d{3,10}, "+addressWords+"(?: "+addressWords+"){0,3}$","u");
  const contactLines=footer.slice(3);
  const emailAt=contactLines.findIndex(({text})=>/^@: [a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9.-]{1,110}\.[a-z]{2,24}$/i.test(text));
  if(emailAt<1 || emailAt>3 || !contactLines.slice(0,emailAt).every(({text})=>phone.test(text)) ||
     !address.test(contactLines[emailAt+1]?.text??"") || !locality.test(contactLines[emailAt+2]?.text??"") ||
     contactLines.slice(emailAt+1,emailAt+3).some(({text})=>changesOrder.test(text))) return null;
  const legal=contactLines.slice(emailAt+3).map(x=>x.text).join(" ");
  if(legal) {
    const notice=/^All official communications from ([\p{L}][\p{L}\d .&"'\u2018\u2019\u201c\u201d-]{0,73}) are sent only from our authorized corporate email accounts\. For your security, please disregard any messages from unrecognized addresses claiming affiliation with our company\. If in doubt, feel free to contact us directly for verification\.$/iu.exec(legal);
    if(!notice) return null;
    const legalName=canonical(notice[1]);
    const words=canonical(intro[2]).split(" ");
    const abbreviation=words.slice(0,-1).map(w=>w[0]).join("");
    if(legalName!==canonical(intro[2]) && legalName!==words.at(-1)+" "+abbreviation) return null;
  }
  const removed=new Set([greeting.i,author.i,...footer.map(line=>line.i)]);
  const scoped=lines.map((line,i)=>removed.has(i)?"":line).join("\n");
  const candidate=requisitionGrid(scoped);
  if(candidate.kind!=="verified" || !candidate.referenceAppendix || !candidate.technicalRequirements ||
     !candidate.technicalAppendix || candidate.technicalAppendix.length!==strict.technicalAppendix.length ||
     candidate.spans.length!==strict.spans.length ||
     candidate.table.rows.some((row,i)=>row.rowNumber!==strict.table.rows[i]?.rowNumber ||
       row.cells.length!==strict.table.rows[i]?.cells.length || row.cells.some((cell,j)=>cell!==strict.table.rows[i].cells[j])) ||
     candidate.technicalAppendix.some((s,i)=>s.row!==strict.technicalAppendix[i]?.row ||
       s.from!==strict.technicalAppendix[i].from || s.to!==strict.technicalAppendix[i].to)) return null;
  return candidate;
}
