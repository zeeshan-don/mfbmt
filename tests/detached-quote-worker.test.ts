import {it,expect} from "vitest";
import sharp from "sharp";
import {db} from "../src/lib/db";
import {env} from "../src/lib/env";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {quoteTextRows} from "../src/lib/intake/detachedQuoteRows";
async function inventedImage(){
 const xs=[0,90,360,450,540,640],ys=[0,42,78,114,150],cells=[["No","Description","Qty","Unit","Price"],["1","Seal ring","8","BOX","9.60"],["2","Seal ring","8","BOX","9.60"],["3","Bearing","12","PCS","7.40"]];
 const lines=[...xs,...[]].map(x=>'<path d="M'+x+' 0V150"/>').join("")+ys.map(y=>'<path d="M0 '+y+'H640"/>').join("");
 let svg='<svg xmlns="http://www.w3.org/2000/svg" width="641" height="151"><rect width="641" height="151" fill="white"/><rect width="641" height="42" fill="#384654"/><g fill="none" stroke="#ccc">'+lines+'</g>';
 for(let y=0;y<4;y++)for(let x=0;x<5;x++)svg+='<text font-family="Arial" font-size="17" x="'+(xs[x]+10)+'" y="'+(ys[y]+26)+'" fill="'+(y?"#111":"white")+'">'+cells[y][x]+'</text>';
 return sharp(Buffer.from(svg+'</svg>')).png().toBuffer();
}
it("stores detached current lines, not a price, on original and repeat intake",async()=>{
 const inputs={channel:"EMAIL" as const,externalMessageId:"local-fixture-quote-txt",from:"sales@vendor.invalid",to:"intake@test.invalid",body:"We are pleased to provide the following quote.\n1.Test ring-25PCS - 4.20 EA\n2.Test cap-8PCS - 7.15 EA\nOn Mon, Someone wrote:\n> 1.Private request-18NOS - 1.00 EA"};
 const a=await ingestInboundMessage(inputs);expect(await processInboundMessage(a.messageId)).toEqual({outcome:"not_rfq"});
 const msg=await db.message.findUniqueOrThrow({where:{id:a.messageId}}),v=JSON.parse(msg.rawMeta!).detachedQuote;
 expect(msg.enquiryId).toBeNull();expect(msg.classification).toBe("SUPPLIER");expect(v.rows.map((r:ReturnType<typeof quoteTextRows>[number])=>[r.quantity,r.observedPrice,r.currency,r.pricingEligible])).toEqual([[25,"4.20",null,false],[8,"7.15",null,false]]);
 expect((await ingestInboundMessage(inputs)).duplicate).toBe(true);
});
it("reads a newly generated image quotation through inbound retention; duplicate-looking rows remain distinct and not orderable",async()=>{
 const old=env.OCR_PROVIDER;env.OCR_PROVIDER="auto";try{
 const a=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"local-fixture-synthetic-grid",from:"sales@vendor.invalid",to:"intake@test.invalid",body:"Please find attached our quotation as requested.",attachments:[{filename:"test-quote.png",buffer:await inventedImage()}]});
 expect(await processInboundMessage(a.messageId)).toEqual({outcome:"not_rfq"});
 const msg=await db.message.findUniqueOrThrow({where:{id:a.messageId}});const v=JSON.parse(msg.rawMeta!).detachedQuote;
 expect(msg.enquiryId).toBeNull();expect(v.documents[0].status).toBe("transcribed");
 expect(v.rows.map((r:ReturnType<typeof quoteTextRows>[number])=>[r.rowNumber,r.quantity,r.observedPrice,r.unit,r.currency,r.pricingEligible])).toEqual([[1,8,"9.60","BOX",null,false],[2,8,"9.60","BOX",null,false],[3,12,"7.40","PCS",null,false]]);
 expect(await db.supplierEmailReply.count()).toBe(0);expect(await db.enquiryItem.count()).toBe(0);
 }finally{env.OCR_PROVIDER=old}
},70_000);
