import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { verifyRetainedWhatsAppProducts as verify } from "../src/lib/workflow/whatsappTextProof";

const text = "Please quote the following items.\n1. M8 STAR WASHER-17NOS\n2. SS M10 LOCKNUT-95PCS";
const digest = (body:string) => createHash("sha256").update(body).digest("hex");
const rows = [
 {lineNo:1,description:"M8 STAR WASHER",quantity:17,unit:"pcs",specSource:"EXTRACTED",specConfirmedAt:null,approvedOfferId:null},
 {lineNo:2,description:"SS M10 LOCKNUT",quantity:95,unit:"pcs",specSource:"EXTRACTED",specConfirmedAt:null,approvedOfferId:null},
];
const source = {id:"native-fixture",channel:"WHATSAPP",direction:"INBOUND",body:text,bodyHash:digest(text),bodyRetained:true,
  toPhoneNumberId:"fixture-number",receivedAt:new Date("2026-12-21T08:00:00.000Z")};
const base={source,enquiryText:text,lines:rows,nativeText:true,providerReply:false,hasAttachments:false,currentRfq:true};
const input = (body:string) => ({...base,enquiryText:body,source:{...source,body,bodyHash:digest(body)}});
it("proves actual written WhatsApp line provenance without changing quantities or units",()=> {
 expect(verify(base)?.rows).toEqual([
  {lineNo:1,sourceLine:2,description:"M8 STAR WASHER",quantity:17,writtenUnit:"NOS"},
  {lineNo:2,sourceLine:3,description:"SS M10 LOCKNUT",quantity:95,writtenUnit:"PCS"},
 ]);
});
it("compares persisted ordinals rather than the accidental storage iteration order",()=> {
 expect(verify({...base,lines:[rows[1],rows[0]]})).toEqual(verify(base));
 expect(verify({...base,lines:[rows[0],{...rows[1],lineNo:1}]})).toBeNull();
});
it.each([
 ["unwritten unit", input(text.replace("95PCS","95"))],
 ["quoted prior request", input("Forwarded message:\n> "+text.replaceAll("\n","\n> "))],
 ["gapped line identifiers", input(text.replace("2. SS","3. SS"))],
 ["receipt only", input("Thank you, received.")],
 ["non-text event", {...base,nativeText:false}],
 ["an already connected reply", {...base,providerReply:true}],
 ["competing attached source", {...base,hasAttachments:true}],
 ["missing second saved line", {...base,lines:rows.slice(0,1)}],
 ["wrong saved quantity", {...base,lines:[{...rows[0],quantity:71},rows[1]]}],
 ["wrong saved unit", {...base,lines:[{...rows[0],unit:"set"},rows[1]]}]
] as const)("does not automatically mark an incomplete or out-of-scope read: %s",(_,e)=>expect(verify(e)).toBeNull());

