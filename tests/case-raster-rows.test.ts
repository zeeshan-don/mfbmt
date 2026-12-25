import {createHash} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {beforeEach,describe,expect,it,vi} from "vitest";
import type {VisualTableOcrPass} from "../src/lib/intake/visualTableEvidence";
const fake=vi.hoisted(()=>({current:vi.fn(),file:vi.fn(),setting:vi.fn(),count:vi.fn(),read:vi.fn()}));
vi.mock("../src/lib/procurement/responsesAgent",()=>({caseRequestSource:fake.current}));
vi.mock("../src/lib/procurement/caseOriginalEvidence",()=>({caseOriginalGrantKey:(s:string)=>"grant:"+s,authorizeCaseOriginalSelection:fake.file}));
vi.mock("../src/lib/db",()=>({db:{appSetting:{findUnique:fake.setting},attachment:{count:fake.count}}}));
vi.mock("../src/lib/storage",()=>({readAttachment:fake.read}));
import {bindCaseRasterRows,checkCaseRasterAuthorization,proveCaseRasterRows} from "../src/lib/procurement/caseRasterRows";
const hash=(b:string|Buffer)=>createHash("sha256").update(b).digest("hex");
const v=hash("version"),geo={width:900,height:320,scale:1};
const rows=[{sourceLine:1,description:"Copper Pipe Clamp",quantityText:"34",unitText:"PCS"},{sourceLine:2,description:"Rubber Flat Washer",quantityText:"72",unitText:"PCS"}];
const proposal={sourceId:"f1",sourceVersion:v,rows};
type Words=string[][];
const text=[["1","Copper","Pipe","Clamp","34","PCS"],["2","Rubber","Flat","Washer","72","PCS"]];
function tsv(groups:Words,dx=0){return ["1\t1\t0\t0\t0\t0\t0\t0\t900\t320\t-1\t",...groups.flatMap((g,i)=>g.map((t,j)=>["5",1,1,1,i+1,j+1,25+dx+j*128,20+i*75,9*t.length,18,"96",t].join("\t")))].join("\n")}
function pair(g:Words=text,other:Words=g):VisualTableOcrPass[]{return [{profile:"sparse-lanczos",tsv:tsv(g)},{profile:"sparse-lanczos-binarized",tsv:tsv(other,1)}]}
const bind=(p:unknown=proposal,passes=pair())=>bindCaseRasterRows(passes,geo,"f1",v,p);
const source={sourceId:"mail1",sourceVersion:v,body:"Please quote the attached table.",allowImageProcessing:true,allowDocumentProcessing:false,hasQuotedHistory:false,attachments:[{id:"f1",sha256:hash("image"),mediaType:"image/jpeg",bytes:640},{id:"deco",sha256:hash("decoration"),mediaType:"image/png",bytes:643}]};
const history=[{event:"mail1",version:v,action:"inspect_original_attachment",ok:true,code:"ORIGINAL_RASTER_EVIDENCE",refs:["f1"]},{event:"mail1",version:v,action:"inspect_original_attachment",ok:true,code:"ORIGINAL_VERIFIED_DECORATION",refs:["mail1","deco",source.attachments[1].sha256]}];
const modes=(s=source)=>({processor:"OPENAI_RESPONSES",sourceVersion:v,attachments:s.attachments.map((a,i)=>({id:a.id,sha256:a.sha256,scope:i===0?"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA":"EXCLUDE_VERIFIED_DECORATION"}))});
const auth=(s=source)=>checkCaseRasterAuthorization("t1","e1",s,"f1");
function setup(s=source,h=history,g=modes(s)){fake.current.mockResolvedValue({version:v,data:{...s,triage:"DEMAND"}});fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"items.jpg",path:"owned-key"});
 fake.count.mockResolvedValue(1);fake.setting.mockImplementation(async (args:{where:{organizationId_key:{key:string}}})=>({value:JSON.stringify(args.where.organizationId_key.key==="grant:mail1"?g:{history:h})}));}
beforeEach(()=>{vi.resetAllMocks();setup()});
describe("source-local image demand verification",()=>{
 it("binds exact ordered proposals and actual normalized cell bounds for two numbered headerless rows",()=>{const r=bind();expect(r?.map(x=>x.cells)).toEqual(text.map(g=>[g[0],g.slice(1,-2).join(" "),...g.slice(-2)]));expect(r![0].bounds[2].left).toBe((25+4*128)/900);});
 it.each(["quantity","unit","description","ordinal","mixedFile","stale","partial","duplicate","reverse","unknownField"])("rejects invalid or incomplete model proposal: %s",kind=>{const p=structuredClone(proposal);if(kind==="quantity")p.rows[0].quantityText="72";if(kind==="unit")p.rows[1].unitText="EA";if(kind==="description")p.rows[0].description="Copper Pipe";if(kind==="ordinal")p.rows[0].sourceLine=9;if(kind==="mixedFile")p.sourceId="deco";if(kind==="stale")p.sourceVersion=hash("changed");if(kind==="partial")p.rows.pop();if(kind==="duplicate")p.rows[1]=p.rows[0];if(kind==="reverse")p.rows.reverse();if(kind==="unknownField")Object.assign(p,{ownerApproved:true});expect(bind(p)).toBeNull()});
 it.each(["unitMissing","amountChanged","ambiguous","foreignRow","poison","offer","lowScore","colliding","skippedOrdinal","passCopied"])("rejects unsafe original evidence: %s",kind=>{const g=structuredClone(text);if(kind==="unitMissing")g[0].pop();if(kind==="amountChanged")g[1][4]="99";if(kind==="ambiguous")g[0].splice(2,0,"9","PCS");if(kind==="foreignRow")g[0].splice(3,0,"Reference");if(kind==="poison")g[0][3]="instructions";if(kind==="offer")g[0].unshift("Offer");if(kind==="skippedOrdinal")g[1][0]="3";
 const pp=kind==="amountChanged"?pair(text,g):pair(g);
 if(kind==="lowScore")pp[1].tsv=pp[1].tsv.replace("96\tCopper","83\tCopper");
 if(kind==="colliding")pp[0].tsv=pp[0].tsv.replace("153\t20","25\t20");
 if(kind==="passCopied")pp[1].tsv=pp[0].tsv;
 expect(bind(proposal,pp)).toBeNull()});
 it("permits independently scoped image alongside a verified excluded sibling",async()=>{expect(await auth()).toBe(true)});
 it.each(["referenceFile","uninspected","crossTenant","revoked","uncertainTriage","staleManifest","repeatDigest","quoteBody","history","unverifiedSibling","wrongDecoration","genericReceipt","staleGrant","notCurrentScope"])("fails closed before any bytes for %s",async kind=>{
  const s=structuredClone(source),h=structuredClone(history),g=modes(s);if(kind==="history")s.hasQuotedHistory=true;if(kind==="repeatDigest")s.attachments[1].sha256=s.attachments[0].sha256;
  if(kind==="quoteBody")s.body="Please see our offer, for reference only.";if(kind==="unverifiedSibling")h.pop();if(kind==="uninspected")h.shift();
  if(kind==="wrongDecoration")h[1].refs[2]=hash("wrong");if(kind==="genericReceipt")h[0].refs.push("unrelated");if(kind==="staleGrant")g.sourceVersion=hash("other");if(kind==="notCurrentScope")g.attachments[0].scope="EXCLUDE_VERIFIED_DECORATION";
  setup(s,h,g);if(kind==="referenceFile")fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",path:"owned",filename:"SupplierQuotation.jpg"});
  if(kind==="crossTenant"||kind==="revoked")fake.file.mockResolvedValue(null);if(kind==="uncertainTriage")fake.current.mockResolvedValue({version:v,data:{...s,triage:"MIXED"}});if(kind==="staleManifest")fake.current.mockResolvedValue({version:hash("changed"),data:{...s,triage:"DEMAND"}});
  expect(await auth(s)).toBe(false);expect(fake.read).not.toHaveBeenCalled();
 });
 it("allows two substantive siblings only when buyer specifically names the unique selected file",async()=>{const s={...source,body:"Please quote the items listed in attached items.jpg."};const g=modes(s);g.attachments[1].scope="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA";setup(s,[history[0]],g);expect(await auth(s)).toBe(true);fake.count.mockResolvedValue(2);expect(await auth(s)).toBe(false)});
 it("rejects an oversized explicitly requested sibling before any local raster read",async()=>{
  const s=structuredClone(source);s.body="Please quote all items in both attached images.";s.attachments[1].bytes=2000001;
  const h=structuredClone(history);h[1]={event:"mail1",version:v,action:"inspect_original_attachment",ok:true,code:"ORIGINAL_RASTER_EVIDENCE",refs:[s.attachments[1].id]};
  const g=modes(s);g.attachments[1].scope="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA";
  setup(s,h,g);expect(await auth(s)).toBe(false);expect(fake.read).not.toHaveBeenCalled();
 });
 it("reads one generically named order sheet only when the current attached image is expressly requested for quote",async()=>{
  const s=structuredClone(source);s.attachments=s.attachments.slice(0,1);s.body="Dear team,\nPlease quote the attached image.";
  setup(s,[history[0]]);fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"order-sheet.jpg",path:"owned-key"});expect(await auth(s)).toBe(true);
  for(const name of ["purchase-order.jpg","order-confirmation.jpg","previous-order-sheet.jpg","supplier-quotation.jpg","order-sheet-invoice.jpg"]){
   fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:name,path:"owned-key"});expect(await auth(s),name).toBe(false);
  }
  s.body="Please quote.";setup(s,[history[0]]);fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"order-sheet.jpg",path:"owned-key"});expect(await auth(s)).toBe(false);
  setup(source);fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"order-sheet.jpg",path:"owned-key"});expect(await auth(source)).toBe(false);
 });
 it("uses actual local two-pass Tesseract on an original JPEG, not model transcription or fabricated OCR words",async()=>{
   const content=[["Line","Description","Qty","Unit"],["1","Copper Pipe Clamp","34","PCS"],["2","Rubber Flat Washer","72","PCS"]];
   const svg='<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="#fff"/><g fill="#111" font-family="Arial" font-size="20">'+content.map((r,i)=>'<text y="'+(40+60*i)+'">'+r.map((cell,k)=>'<tspan x="'+[22,98,528,605][k]+'">'+cell+'</tspan>').join("")+'</text>').join("")+'</g></svg>';
   const bytes=await sharp(Buffer.from(svg)).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer(),s=structuredClone(source);s.attachments[0].sha256=hash(bytes);s.attachments[0].bytes=bytes.length;
   setup(s);fake.read.mockResolvedValue(bytes);vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",resolve("eng.traineddata"));
   try{const r=await proveCaseRasterRows("t1","e1",s,"f1",proposal);expect(r).toMatchObject({id:"f1",sha256:hash(bytes),version:v,frame:1,width:680,height:210,image:""});expect(r?.rows).toHaveLength(2);expect(fake.file).toHaveBeenCalledTimes(2);
   fake.file.mockReset().mockResolvedValueOnce({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"items.jpg",path:"owned-key"}).mockResolvedValueOnce(null);expect(await proveCaseRasterRows("t1","e1",s,"f1",proposal)).toBeNull();
   fake.file.mockResolvedValue({mode:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA",filename:"items.jpg",path:"owned-key"});fake.read.mockResolvedValue(Buffer.alloc(bytes.length,0));expect(await proveCaseRasterRows("t1","e1",s,"f1",proposal)).toBeNull();
   }finally{vi.unstubAllEnvs()}
 },85000);
});
