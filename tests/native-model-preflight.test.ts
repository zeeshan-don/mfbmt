import {expect,it,vi} from "vitest";
import {nativeModelPreflight} from "../src/lib/procurement/modelReadiness";
import {responsesTurn} from "../src/lib/procurement/responsesWire";
it("explains missing case-level settings without giving permission, claiming a usable credential or revealing configuration values",()=>{
 const base={ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-secret",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10"};
 expect(nativeModelPreflight("planner",base)).toEqual([]);
 const issues=nativeModelPreflight("governor",{...base,ARGUS_CASE_GOVERNOR_KEY:" ",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"eight"});
 expect(issues).toEqual(["ASTRA_CREDENTIAL_NOT_SET","ASTRA_PRICING_NOT_CONFIGURED"]);expect(JSON.stringify(issues)).not.toContain("fixture-secret");
 expect(nativeModelPreflight("planner",{...base,ARGUS_RESPONSES_ENABLED:"0",ARGUS_RESPONSES_MODEL:"wrong"})).toEqual(["RESPONSES_EXPLICITLY_DISABLED","SOL_MODEL_ROUTE_MISMATCH"]);
});
it("retains only the actual HTTP status of an explicit provider rejection, without consuming its private body",async()=>{
 const reject={ok:false,status:401,headers:new Headers(),text:vi.fn(),json:vi.fn()};
 try{vi.stubGlobal("fetch",vi.fn(async()=>reject));await expect(responsesTurn({key:"fixture-only",model:"gpt-6.2-sol",effort:"low",inputRate:2,outputRate:10,maxOutput:128,timeoutMs:1000},[])).rejects.toMatchObject({code:"MODEL_ACCESS_REJECTED",retryable:false,httpStatus:401});expect(reject.text).not.toHaveBeenCalled();expect(reject.json).not.toHaveBeenCalled();}finally{vi.unstubAllGlobals();}
});
