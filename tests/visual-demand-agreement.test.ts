
import { describe, expect, it } from "vitest";
import type { ExtractionOutput, ItemDraft, SourceDocument } from "../src/lib/ai/extract";
import { agreeOnVisualDemand } from "../src/lib/intake/visualDemandAgreement";

const image="data:image/png;base64,AAAA";
const docs: SourceDocument[]=["buyer-schedule.png","image002.png"].map(filename=>({filename,kind:"image",text:"",images:[image]}));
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
    {filename:"buyer-schedule.png",page:null,complete:true,demandRowNumbers:[1]},
    {filename:"image002.png",page:null,complete:true,demandRowNumbers:[],explicitlyNonDemand:true},
  ]},
});
describe("independent source agreement",()=>{
  it("accepts a complete matching row even with a separately checked no-demand image",()=>{
    const result=agreeOnVisualDemand(output("model-a"),output("model-b"),docs);
    expect(result).toEqual([{description:desc,quantity:46,unit:"pcs",sourceRef:ref,evidence:"independent_models",originalText:row.evidence[0].quote}]);
  });
  it("does not accept two results from the same model",()=>{
    expect(agreeOnVisualDemand(output("model-a"),output("MODEL-A"),docs)).toBeNull();
  });
  it("does not treat an unread logo candidate as irrelevant",()=>{
    const b=output("model-b");
    delete b.vision!.sourceReads![1].explicitlyNonDemand;
    expect(agreeOnVisualDemand(output("model-a"),b,docs)).toBeNull();
  });
  it("blocks conflicting original spec wording even when the model outputs the same description",()=>{
    const b=output("model-b");
    b.items[0].evidence![0].quote=b.items[0].evidence![0].quote!.replace("A2-70","A4-80");
    expect(agreeOnVisualDemand(output("model-a"),b,docs)).toBeNull();
  });
});

