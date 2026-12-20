
import { describe, expect, it } from "vitest";
import type { ExtractionOutput, ItemDraft, SourceDocument } from "../src/lib/ai/extract";
import { agreeOnVisualDemand } from "../src/lib/intake/visualDemandAgreement";

const image="data:image/png;base64,AAAA";
const docs: SourceDocument[]=["buyer-schedule.png","image002.png"].map(filename=>({filename,kind:"image",format:"PNG",pageCount:1,metadata:{frameCount:1},text:"",images:[image]}));
const desc="M12 x 50 Hex Bolt DIN 933 A2-70";
const ref="buyer-schedule.png image row 1";
const row={description:desc,quantity:46,unit:"pcs",sourceRef:ref,missingFields:[],confidence:{},clarificationQuestion:null,
  category:null,brand:null,size:null,material:null,grade:null,pressureRating:null,schedule:null,standard:null,
  evidence:[{field:"description",value:desc,sourceRef:ref,quote:"1 | " + desc + " | 46 PCS"}],
} satisfies ItemDraft;
const output=(model:string):ExtractionOutput=>({
  source:"ai",
  extraction:{isRfq:true,classification:"RFQ",classificationConfidence:0.9,classificationReason:"Synthetic",
    items:[row],unreadableParts:[],notes:null},
  items:[structuredClone(row)],vision:{attempted:true,succeeded:true,model,imageCount:2,sourceReads:[
    {filename:"buyer-schedule.png",page:null,complete:true,blind:true,provider:"test",requestedModel:model,providerModel:model,demandRowNumbers:[1]},
    {filename:"image002.png",page:null,complete:true,blind:true,provider:"test",requestedModel:model,providerModel:model,demandRowNumbers:[],explicitlyNonDemand:true},
  ]},
});
describe("independent source agreement",()=>{
  it("accepts a complete matching row even with a separately checked no-demand image",()=>{
    const result=agreeOnVisualDemand(output("model-a"),output("model-b"),docs);
    expect(result).toEqual([{description:desc,quantity:46,unit:"pcs",sourceRef:ref,evidence:"independent_models",originalText:row.evidence[0].quote}]);
  });
  it("binds an indexed quantity-first schedule without discarding mismatched indexes or extra cells",()=>{
    const run=(left:string,right=left)=>{
      const a=output("a"), b=output("b");
      a.items[0].evidence![0].quote=left; b.items[0].evidence![0].quote=right;
      return agreeOnVisualDemand(a,b,docs);
    };
    for (const prefix of ["1 | 46 | PCS", "1. | 46 PCS"])
      expect(run(prefix+" | "+desc)).toMatchObject([{description:desc,quantity:46,unit:"pcs"}]);
    for (const prefix of ["2 | 46 | PCS", "1 46 PCS", "1 | 64 | PCS", "1 | 46 | KG", "1 | 46 | PCS | offer"])
      expect(run(prefix+" | "+desc)).toBeNull();
    expect(run("1 | 46 | PCS | "+desc, "1 | 64 | PCS | "+desc)).toBeNull();
  });
  it("does not accept two results from the same model",()=>{
    expect(agreeOnVisualDemand(output("model-a"),output("MODEL-A"),docs)).toBeNull();
  });
  it("does not treat an unread logo candidate as irrelevant",()=>{
    const b=output("model-b");
    delete b.vision!.sourceReads![1].explicitlyNonDemand;
    expect(agreeOnVisualDemand(output("model-a"),b,docs)).toBeNull();
  });
  it("holds incomplete PDF and multiframe reads even if both models agree",()=>{
    const a=output("a"), b=output("b");
    const pdf={...docs[1],kind:"pdf" as const,pageCount:2,imagePages:[1],metadata:{declaredPageCount:2,skippedPages:0}};
    a.vision!.sourceReads![1].page=1; b.vision!.sourceReads![1].page=1;
    expect(agreeOnVisualDemand(a,b,[docs[0],pdf])).toBeNull();
    a.vision!.sourceReads![1].page=null; b.vision!.sourceReads![1].page=null;
    expect(agreeOnVisualDemand(a,b,[docs[0],{...docs[1],metadata:{frameCount:2}}])).toBeNull();
  });
  it("holds a correlated, unidentified or OCR-fed page even when configured names differ",()=>{
    for (const bad of [{providerModel:"A"},{providerModel:undefined},{provider:""},{blind:false}]) {
      const a=output("a"), b=output("b");
      Object.assign(b.vision!.sourceReads![1],bad);
      expect(agreeOnVisualDemand(a,b,docs)).toBeNull();
    }
  });
  it("rejects a shared misparsed quantity, missing spec cell or guessed description",()=>{
    const test=(quote:string)=>{const a=output("a"), b=output("b");
      a.items[0].evidence![0].quote=quote; b.items[0].evidence![0].quote=quote;
      expect(agreeOnVisualDemand(a,b,docs)).toBeNull();
    };
    test("1 | "+desc+" | 64 PCS"); test("1 | "+desc+" | grade 8.8 | 46 PCS"); test("1 | other bolts | 46 PCS");
  });
  it("blocks conflicting original spec wording even when the model outputs the same description",()=>{
    const b=output("model-b");
    b.items[0].evidence![0].quote=b.items[0].evidence![0].quote!.replace("A2-70","A4-80");
    expect(agreeOnVisualDemand(output("model-a"),b,docs)).toBeNull();
  });
});

