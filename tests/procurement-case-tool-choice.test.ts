import {afterEach,expect,it,vi} from "vitest";
import {responsesTurn,type AgentWireConfig} from "../src/lib/procurement/responsesWire";
import {waitTool} from "../src/lib/procurement/casePlanner";
afterEach(()=>vi.unstubAllGlobals());
const config:AgentWireConfig={key:"fixture-only",model:"gpt-6.2-sol",effort:"low",inputRate:2,outputRate:10,maxOutput:768,timeoutMs:1000};
it.each([{purpose:"case_planner",wait:true,required:true},{purpose:"case_planner",wait:false,required:false},{purpose:"case_governor",wait:true,required:false},{purpose:undefined,wait:true,required:false}] as const)("requests one model-chosen action only when a native case planner has its safe wait: %j",async({purpose,wait,required})=>{
 const f=vi.fn(async()=>Response.json({id:"dry",model:"gpt-6.2-sol",status:"completed",output:[{type:"function_call",name:"wait_for_case_event",arguments:"{}",call_id:"w"}],usage:{input_tokens:1,output_tokens:1}}));vi.stubGlobal("fetch",f);
 const menu=wait?[waitTool]:[];const actual=await responsesTurn({...config,purpose},[],menu);const q=JSON.parse(String((f.mock.calls as unknown as [unknown,RequestInit][])[0][1].body));expect(q.tools).toEqual(menu);expect(q.parallel_tool_calls).toBe(false);expect(q.tool_choice).toBe(required?"required":undefined);expect(actual.calls[0].name).toBe("wait_for_case_event");
});