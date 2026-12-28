import {expect,it,vi} from "vitest";
import {buildCaseFrame} from "../src/lib/procurement/caseActions";
import {driveProcurementCase,type CaseFrame,type CasePorts} from "../src/lib/procurement/casePlanner";
import type {Prisma} from "@prisma/client";
const source=vi.hoisted(()=>vi.fn());
const work=vi.hoisted(()=>vi.fn());
vi.mock("../src/lib/procurement/responsesAgent",()=>({caseRequestSource:source}));
vi.mock("../src/lib/procurement/responsesDemand",()=>({sourceWorklist:work}));
it("exposes only authored-body source correction while physical rows remain, even after prior speculative research",async()=>{
 const version="a".repeat(64),sourceId="fixture-source",scope={tenant:"tenant",enquiry:"case"};
 source.mockResolvedValue({version,data:{sourceVersion:version,sourceId,triage:"DEMAND",body:"Please quote:\n1. Washer - 2 PCS\n2. 1/2 inch coupling - 3 PCS",attachments:[],allowNonbindingRfq:true,sourcingResearchEnabled:true,allowCommercialData:true}});
 work.mockResolvedValue({remainingSourceLineCount:1,pendingSourceLines:[3],uncheckedLineCount:0});
 const state={sourceVersion:version,phase:"READING",read:true,demand:true,stock:true,researched:true,ranked:"b".repeat(64),remainingInputs:0,uncheckedRows:0};
 const tx={appSetting:{findFirst:vi.fn().mockResolvedValue({value:JSON.stringify(state)})},enquiryItem:{count:vi.fn().mockResolvedValue(1)}} as unknown as Prisma.TransactionClient;
 const f=await buildCaseFrame(tx,scope,{enquiryId:scope.enquiry,jobId:"job",workerId:"worker",attempt:1},{version,revision:3,calls:3,charge:0,last:"SOURCE_ROWS_PARTIALLY_BOUND",history:[]});
 expect(f?.facts).toMatchObject({triage:"DEMAND",remainingSourceRows:1,pendingSourceLines:[3],sourceBindingIncomplete:true});
 expect(f?.operations.map(x=>x.spec.name).sort()).toEqual(["read_request","save_extracted_demand"]);expect(f?.waits).toEqual([]);
});
it("settles incomplete provider response with explicit reason and no execution or retry",async()=>{
 const scope={tenant:"tenant",enquiry:"case"},frame:CaseFrame={revision:1,events:[{id:"source",version:"version",lane:"request"}],operations:[{eventId:"source",effect:"read",spec:{name:"read_request",description:"read",strict:true,type:"function",parameters:{type:"object",properties:{},required:[],additionalProperties:false}}}],facts:{sourceBindingIncomplete:true,pendingSourceLines:[3]}};
 const ports:CasePorts={snapshot:vi.fn().mockResolvedValue(frame),reserve:vi.fn().mockResolvedValue("claim"),infer:vi.fn().mockResolvedValue({id:"response",calls:[],items:[],usage:{input_tokens:100,output_tokens:1200},issue:"MODEL_RESPONSE_INCOMPLETE"}),settle:vi.fn().mockResolvedValue(undefined),execute:vi.fn(),close:vi.fn().mockResolvedValue(undefined),interrupt:vi.fn()};
 expect(await driveProcurementCase(scope,ports,4)).toBe("MODEL_RESPONSE_INCOMPLETE");expect(ports.infer).toHaveBeenCalledTimes(1);expect(ports.settle).toHaveBeenCalledTimes(1);expect(ports.close).toHaveBeenCalledWith(scope,"claim","MODEL_RESPONSE_INCOMPLETE");expect(ports.execute).not.toHaveBeenCalled();expect(ports.interrupt).not.toHaveBeenCalled();
});
