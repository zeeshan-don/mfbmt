import { procurementUnit } from "../catalog/procurementUnits";
import { sha256 } from "../crypto";
import { verifyBodySchedule } from "../intake/bodyScheduleProof";

type NativeSource = { id:string; channel:string; direction:string; body:string|null; bodyHash:string|null;
 bodyRetained:boolean; toPhoneNumberId:string|null; receivedAt:Date };
type StoredLine = { lineNo:number; description:string; quantity:number|null; unit:string|null;
 specSource:string; specConfirmedAt:Date|null; approvedOfferId:string|null };

/** A read-only proof of exact wording, line count and units. This deliberately provides
 * no customer identity, sourcing, offer, stock, purchase or pricing authority. */
export function verifyRetainedWhatsAppProducts(input:{ source:NativeSource|null; enquiryText:string; lines:readonly StoredLine[];
 nativeText:boolean; providerReply:boolean; hasAttachments:boolean; currentRfq:boolean }) {
 const s=input.source;
 if(!s || !input.nativeText || input.providerReply || input.hasAttachments || !input.currentRfq ||
  s.channel!=="WHATSAPP" || s.direction!=="INBOUND" || !s.bodyRetained || !s.toPhoneNumberId ||
  !Number.isFinite(s.receivedAt.getTime()) || !s.body || s.body.length>=20000 ||
  s.body!==input.enquiryText || s.bodyHash!==sha256(s.body)) return null;
 const proof=verifyBodySchedule(s.body);
 if(proof.kind!=="verified" || proof.table.id!=="email-body:compact-numbered:1" ||
   proof.unresolvedContext || proof.table.rows.length!==input.lines.length ||
   !input.lines.length || input.lines.length>100) return null;
 // The database read is unordered; each persisted ordinal must still match exactly.
 const saved=[...input.lines].sort((a,b)=>a.lineNo-b.lineNo);
 const checked=[];
 for(const [idx,row] of proof.table.rows.entries()){
  const line=saved[idx]; const [ordinal,description,quantity,unit]=row.cells,amount=Number(quantity);
  // Only positive, unambiguous integer counts; preserve written quantities and labels.
  if(line.lineNo!==idx+1 || ordinal!==String(idx+1) || line.description!==description ||
   !/^[1-9]\d{0,8}$/.test(quantity) || !Number.isSafeInteger(amount) || amount!==line.quantity ||
   !procurementUnit(unit) || procurementUnit(unit)!==procurementUnit(line.unit) ||
   line.specSource!=="EXTRACTED" || line.specConfirmedAt || line.approvedOfferId) return null;
  checked.push({lineNo:line.lineNo,sourceLine:row.rowNumber,description,quantity:amount,writtenUnit:unit});
 }
 return {messageId:s.id,sourceSha256:s.bodyHash,rows:checked};
}
