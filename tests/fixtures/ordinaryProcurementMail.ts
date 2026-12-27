import PDFDocument from "pdfkit";
import {generateKeyPairSync,createHash} from "node:crypto";
import {Resolver} from "node:dns/promises";
import {dkimSign} from "mailauth";
import {vi} from "vitest";
export const cols=["Line","Description","SKU","Specification","Qty","Unit","Available qty","MOQ","Pack size","Unit price","Currency","Lead time (days)","Deviations"];
export const terms=()=>["Quotation: CONTROLLED-Q-111","Revision: 2","Deliver to: Controlled warehouse","Payment terms: Net 30 days","Valid until: "+new Date(Date.now()+7*86400000).toISOString().slice(0,10),"Freight: Included in unit price","Duty: Included in unit price","Tax: 0%","Lead time basis: Calendar days from receipt of PO"].join("\n");
export async function fixtureQuotePdf(table:readonly(readonly string[])[],ruled=true){
 const offsets=[30,80,350,520,1120,1190,1260,1370,1440,1530,1640,1720,1860,1980],doc=new PDFDocument({size:[2020,620],compress:false});const chunks:Buffer[]=[];const bytes=new Promise<Buffer>(resolve=>{doc.on("data",(v:Buffer)=>chunks.push(v));doc.on("end",()=>resolve(Buffer.concat(chunks)));});doc.fontSize(8).text("Quotation",30,25);
 const ys=Array.from({length:table.length+1},(_,i)=>65+i*38);if(ruled){for(const x of offsets)doc.moveTo(x,ys[0]).lineTo(x,ys.at(-1)!).stroke();for(const y of ys)doc.moveTo(offsets[0],y).lineTo(offsets.at(-1)!,y).stroke();}
 for(const [i,r] of table.entries())for(const [k,v] of r.entries())doc.text(v,offsets[k]+4,ys[i]+8,{lineBreak:false});doc.end();return bytes;
}
const fixtureKeys=new Map<string,string>();
export async function fixtureMime(from:string,to:string,subject:string,id:string,body:string,pdf?:Buffer,parent?:string,html?:string,attachment?:{filename:string;contentType:string}){
 const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});const txt="v=DKIM1; k=rsa; p="+publicKey.export({format:"der",type:"spki"}).toString("base64");
 const domain=from.split("@")[1];if(!domain.endsWith(".test")||!to.endsWith(".test"))throw Error("Synthetic addresses required");
 const content=html!==undefined?["Content-Type: multipart/alternative; boundary=qa-boundary","","--qa-boundary","Content-Type: text/plain; charset=utf-8","",body,"--qa-boundary","Content-Type: text/html; charset=utf-8","",html,"--qa-boundary--",""]:pdf?["Content-Type: multipart/mixed; boundary=qa-boundary","","--qa-boundary","Content-Type: text/plain; charset=utf-8","",body,"--qa-boundary","Content-Type: "+(attachment?.contentType??"application/pdf"),"Content-Disposition: attachment; filename="+(attachment?.filename??"offer.pdf"),"Content-Transfer-Encoding: base64","",pdf.toString("base64"),"--qa-boundary--",""]:["Content-Type: text/plain; charset=utf-8","",body,""];
 const bytes=Buffer.from(["From: "+from,"To: "+to,"Subject: "+subject,"Date: "+new Date().toUTCString(),"Message-ID: "+id,...(parent?["In-Reply-To: "+parent]:[]),"MIME-Version: 1.0",...content].join("\n").replace(/\r?\n/g,"\r\n"));
 const selector="argusfixture"+createHash("sha256").update(txt).digest("hex").slice(0,12);
 const s=await dkimSign(bytes,{headerList:"from:to:subject:date:message-id:mime-version:content-type"+(parent?":in-reply-to":""),signatureData:[{signingDomain:domain,selector,privateKey:privateKey.export({format:"pem",type:"pkcs8"})}]});
 if(s.errors.length)throw Error("Fixture mail signing");fixtureKeys.set(selector+"._domainkey."+domain,txt);vi.spyOn(Resolver.prototype,"resolveTxt").mockImplementation(async(n)=>{const key=fixtureKeys.get(n);if(!key)throw Error("unexpected fixture lookup");return [[key]];});return Buffer.concat([Buffer.from(s.signatures),bytes]);
}
