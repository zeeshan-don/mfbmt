import {afterEach,expect,it,vi} from "vitest";
import {readOfficeOptionTable} from "../src/lib/unattended/sourceOptionsOfficeTable";
import PDFDocument from "pdfkit";
import {cols,fixtureMime,terms} from "./fixtures/ordinaryProcurementMail";
import {ordinaryContact,parseOrdinaryQuote,verifyOrdinaryMail} from "../src/lib/procurement/ordinaryMail";
import {confirmOwnedSentItem,outboundInternetId} from "../src/lib/email/ownedSentItem";
import {outreachScope} from "../src/lib/procurement/outreachGrant";
const at=new Date(),c={org:"fixture-org",sender:"sales@seller.test",recipient:"proc@buyer.test",domain:"seller.test",subject:"Re: RFQ [ARGUS-RFQ:1234567890abcdef]",internetId:"<m1@seller.test>",rfqRef:"RFQ-1",threadRef:"1234567890abcdef",at};
const row=["1","M10 bolt","BT10","Steel M10 bolt","20","PCS","30","5","1","1.25","AED","3","None"];
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();});
it("enforces exact enquiry, recipient, sender, type, bounded duration, and prohibits live test dispatch",()=>{
 const t={id:"grant-ordinary-1234",organizationId:c.org,enquiryId:"fixture-rfq",sender:c.recipient,recipients:[c.sender],kinds:["RFQ_INITIAL","NEGOTIATION"],notBefore:new Date(Date.now()-60000).toISOString(),expires:new Date(Date.now()+60000).toISOString()};
 vi.stubEnv("ARGUS_TRANSPORT","live");vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",JSON.stringify(t));expect(outreachScope(c.org,"fixture-rfq","RFQ_INITIAL",c.sender,c.recipient)).toBeNull();
 vi.stubEnv("NODE_ENV","development");const allowed=(kind="RFQ_INITIAL",to=c.sender,from=c.recipient,id="fixture-rfq",time=Date.now())=>outreachScope(c.org,id,kind,to,from,time);expect(allowed()).toBe(t.id);expect(allowed("NEGOTIATION")).toBe(t.id);expect(allowed("CUSTOMER_PO")).toBeNull();expect(allowed("RFQ_INITIAL","other@seller.test")).toBeNull();expect(allowed("RFQ_INITIAL",c.sender,c.recipient,"other")).toBeNull();expect(allowed("RFQ_INITIAL",c.sender,"other@buyer.test")).toBeNull();expect(allowed("NEGOTIATION",c.sender,c.recipient,"fixture-rfq",Date.parse(t.expires))).toBeNull();
});
it("binds an Outlook receipt to the exact accepted envelope; no duplicate or uncertain send is retried",async()=>{
 const now=Date.now(),id=outboundInternetId("pinned-operation",c.recipient,c.sender,"RFQ","Body")!,row={id:"native-1",conversationId:"thread-1",internetMessageId:id,isDraft:false,subject:"RFQ",sentDateTime:new Date(now).toISOString(),from:{emailAddress:{address:c.recipient}},toRecipients:[{emailAddress:{address:c.sender}}],ccRecipients:[],bccRecipients:[],body:{content:"Body",contentType:"text"}};let rows=[row];const f=vi.fn(async(url:URL)=>{expect(url.pathname).toBe("/v1.0/me/mailFolders/sentitems/messages");expect(url.searchParams.get("$filter")).toContain(id);return Response.json({value:rows})});vi.stubGlobal("fetch",f);const confirm=()=>confirmOwnedSentItem("synthetic",id,c.recipient,c.sender,"RFQ","Body",now);expect(await confirm()).toEqual({messageId:"native-1",threadId:"thread-1"});rows=[row,row];expect(await confirm()).toBeNull();rows=[{...row,body:{content:"Other",contentType:"text"}}];expect(await confirm()).toBeNull();expect(f).toHaveBeenCalledTimes(3);
});
it("requires an explicit current separately enrolled supplier/address; no inferred tax or price or extra clause",()=>{
 const contact={supplierId:"s1",address:c.sender,domain:c.domain,from:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+60000).toISOString()},p={enabled:true,processor:"OPENAI_RESPONSES",allowFirmCommercialEvidence:true,allowCommercialData:true,allowProcurementText:true,ordinaryOfferContacts:[contact]};
 expect(ordinaryContact(p,"s1",c.sender,at)).toEqual(contact);expect(ordinaryContact(p,"s2",c.sender,at)).toBeNull();expect(ordinaryContact({...p,ordinaryOfferContacts:[contact,contact]},"s1",c.sender,at)).toBeNull();
 const parse=(body:string)=>parseOrdinaryQuote({...c,body},[cols,row],"a".repeat(64));expect(parse(terms())).not.toBeNull();expect(parse(terms().replace("Tax: 0%","Tax: included"))).toBeNull();expect(parse(terms()+"\nSubject to availability")).toBeNull();expect(parse(terms().replace("Duty: Included in unit price","Duty: buyer pays"))).toBeNull();
});
it("verifies an ordinary original attached PDF, direct provider MIME, independent signed sender domain, and complete terms",async()=>{
 const doc=new PDFDocument({size:[1500,500],compress:false});const chunks:Buffer[]=[];const bytes=new Promise<Buffer>(resolve=>{doc.on("data",(v:Buffer)=>chunks.push(v));doc.on("end",()=>resolve(Buffer.concat(chunks)));});doc.fontSize(9).text("Quotation",25,30);
 const xs=[25,65,195,295,475,525,575,685,745,825,915,995,1125,1240],ys=[70,100,130,160];
 for(const x of xs)doc.moveTo(x,70).lineTo(x,160).stroke();for(const y of ys)doc.moveTo(xs[0],y).lineTo(xs.at(-1)!,y).stroke();for(const [i,r] of [cols,row,["2","M12 bolt","BT12","Steel M12 bolt",...row.slice(4)]].entries())for(const [k,v] of r.entries())doc.text(v,xs[k]+4,ys[i]+8,{lineBreak:false});doc.end();
 const pdf=await bytes,body=terms(),packet=await fixtureMime(c.sender,c.recipient,c.subject,c.internetId,body,pdf);
 const table=await readOfficeOptionTable(pdf,"PDF");expect(table.ok,JSON.stringify(table)).toBe(true);if(table.ok)expect(parseOrdinaryQuote({...c,body},table.matrix,"b".repeat(64)),JSON.stringify(table.matrix)).not.toBeNull();
 const match={...c,body,attachments:[{filename:"offer.pdf",buffer:pdf}]};const evidence=await verifyOrdinaryMail(packet,match);
 expect(evidence?.claim.lines[0]).toMatchObject({sellerSku:"BT10",unitPrice:"1.25",available:30});expect(evidence?.claim.tax).toBe("EXPLICITLY_ZERO");expect(await verifyOrdinaryMail(packet,{...match,recipient:"other@buyer.test"})).toBeNull();expect(await verifyOrdinaryMail(packet,{...match,attachments:[{filename:"offer.pdf",buffer:Buffer.from("other")}] })).toBeNull();
});
