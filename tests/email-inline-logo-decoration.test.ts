import sharp from "sharp";
import {beforeAll,expect,it} from "vitest";
import {isSoleBlankInlineLogo} from "../src/lib/email/inlineLogoDecoration";

const cid="test-logo@archive-fixture.example";
const html='<p><img src="cid:'+cid+'" alt="Company logo" width="48" height="12"></p>';
const png=(width=48,height=12)=>sharp({create:{width,height,channels:3,background:"white"}}).png().toBuffer();
let buffer:Buffer;
beforeAll(async()=>{buffer=await png();});
const actual=()=>({filename:"test-logo.png",inlineContentId:cid,explicitInline:true,buffer});
it("accepts only an exact blank-body CID inline logo with verified PNG dimensions",async()=>{
  expect(await isSoleBlankInlineLogo("",html,actual())).toBe(true);
});
it("does not exclude authored demand, a non-logo, an attached file, or an ambiguous CID",async()=>{
  for(const [body,markup,attachment] of [
    ["Please quote 2 pipe couplings.",html,actual()],
    ["",html.replace("Company logo","Gasket sketch"),actual()],
    ["",html,{...actual(),filename:"purchase-request.csv"}],
    ["",html,{...actual(),explicitInline:false}],
    ["",html,{...actual(),inlineContentId:"other@example.test"}],
    ["",html.replace('width="48"','width="48" width="48"'),actual()],
    ["",html+"<img src='cid:specifications@example.test'>",actual()],
    ["","<blockquote>"+html+"</blockquote>",actual()],
    ["",html.replace("cid:"+cid,"https://advertisement.example.test/"),actual()],
    ["",html+"<p>Provide the quote for attached items.</p>",actual()],
  ] as const) expect(await isSoleBlankInlineLogo(body,markup,attachment)).toBe(false);
});
it("checks the image itself, not its filename/type, declared dimensions or partial header",async()=>{
  expect(await isSoleBlankInlineLogo("",html,{...actual(),buffer:await png(480,120)})).toBe(false);
  expect(await isSoleBlankInlineLogo("",html,{...actual(),buffer:Buffer.from("not a valid image")})).toBe(false);
  expect(await isSoleBlankInlineLogo("",html,{...actual(),buffer:buffer.subarray(0,40)})).toBe(false);
});
