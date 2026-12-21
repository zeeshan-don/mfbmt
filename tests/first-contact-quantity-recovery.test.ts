import path from "node:path";
import {describe, expect, it,vi} from "vitest";
import {reconcileLocalCount} from "../src/lib/intake/localQuantityCrop";
const cropDecoder=vi.hoisted(()=>vi.fn(()=>{throw Error("unrelated discrepancies may not enter quantity recovery");}));
vi.mock("sharp",()=>({default:cropDecoder}));
const box={left:.4,top:.1,width:.08,height:.04};
const rows=[{cells:["1","Steel Bearing 6305","12","PCS"] as [string,string,string,string],bounds:[box,box,box,box]}];
describe("source-bound numeric reconciliation never dismisses other full-page conflicts",()=>{
 for(const [title,stock] of [["different product","1 Copper Valve 50mm 12 PCS"],["different unit","1 Steel Bearing 6305 12 SET"],
   ["duplicate quantity read","1 Steel Bearing 6305 14 PCS\n1 Steel Bearing 6305 14 PCS"],
   ["offer columns","Description Qty Unit Price\n1 Steel Bearing 6305 14 PCS"],["missing local reader","1 Steel Bearing 6305 14 PCS"]]){
  it(title,async()=>{
   expect(await reconcileLocalCount(stock,rows,Buffer.alloc(0),800,200,title==="missing local reader"?undefined:path.resolve("eng.traineddata"))).toBeNull();
   expect(cropDecoder).not.toHaveBeenCalled();
  });
 }
});
