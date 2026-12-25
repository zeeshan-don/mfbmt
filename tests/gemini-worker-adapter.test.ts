import {afterEach,expect,it,vi} from "vitest";
import {createGeminiWorkerAdapter,geminiFixtureConfig, type NativeRequest} from "./fixtures/geminiWorkerAdapter";
import {procurementToolSpec} from "../src/lib/procurement/responsesWire";
afterEach(()=>vi.unstubAllEnvs());
function scope(){vi.stubEnv("NODE_ENV","test");vi.stubEnv("ARGUS_TRANSPORT","recording");vi.stubEnv("DATABASE_URL","postgresql://fixture@127.0.0.1/unit_test");return geminiFixtureConfig()}
const user={role:"user",content:"Read this entirely synthetic request."};
function reply(parts:object[],finish="STOP"){return {responseId:"native-r",candidates:[{finishReason:finish,content:{role:"model",parts}}],usageMetadata:{promptTokenCount:12,candidatesTokenCount:2,thoughtsTokenCount:3,totalTokenCount:17}}}
it("round-trips native calls, matched results and opaque signatures without leaking them into worker receipts",async()=>{
 const cfg=scope(),seen:NativeRequest[]=[];
 const send=vi.fn(async (r:NativeRequest)=>{seen.push(r);return seen.length===1?reply([{thoughtSignature:"synthetic-test-signature",functionCall:{id:"n-1",name:"read_request",args:{}}}]):reply([{text:"Done"}])});
 const turn=createGeminiWorkerAdapter(send,2),first=await turn(cfg,[user]);
 expect(first).toMatchObject({usage:{input_tokens:12,output_tokens:5},calls:[{type:"function_call",name:"read_request",call_id:"n-1",arguments:"{}"}]});
 expect(JSON.stringify(first)).not.toContain("synthetic-test-signature");
 const second=await turn(cfg,[user,...first.items,{type:"function_call_output",call_id:"n-1",output:JSON.stringify({ok:true,code:"CURRENT_REQUEST"})}],[]);
 expect(seen[0].tools?.[0].functionDeclarations[0]).toMatchObject({name:"read_request",parametersJsonSchema:procurementToolSpec[0].parameters});
 expect(seen[1].contents.slice(1)).toEqual([{role:"model",parts:[{thoughtSignature:"synthetic-test-signature",functionCall:{id:"n-1",name:"read_request",args:{}}}]},{role:"user",parts:[{functionResponse:{id:"n-1",name:"read_request",response:{ok:true,code:"CURRENT_REQUEST"}}}]}]);expect(seen[1].tools).toBeUndefined();expect(second.calls).toHaveLength(0);
 await expect(turn(cfg,[user])).rejects.toThrow("CALL_LIMIT");expect(send).toHaveBeenCalledTimes(2);
});
it("supports absent native call IDs and does not inject fabricated native IDs into results",async()=>{
 const cfg=scope(),received:NativeRequest[]=[];const turn=createGeminiWorkerAdapter(async r=>{received.push(r);return received.length===1?reply([{functionCall:{name:"read_request",args:{}}}]):reply([{text:"Done"}])});
 const x=await turn(cfg,[user]);await turn(cfg,[user,...x.items,{type:"function_call_output",call_id:x.calls[0].call_id,output:"{}"}]);expect(received[1].contents.at(-1)?.parts[0].functionResponse).not.toHaveProperty("id");
});
it.each(["wrong ID","orphan","duplicate","tampered","image","remote DB","live mail","production"])("rejects %s before any additional dispatch",async kind=>{
 const cfg=scope(),send=vi.fn(async()=>reply([{functionCall:{id:"n1",name:"read_request",args:{}}}]));const turn=createGeminiWorkerAdapter(send);const first=await turn(cfg,[user]);const c=first.items[0],out={type:"function_call_output",call_id:"n1",output:"{}"};let history=[user,c,out] as Record<string,unknown>[];
 if(kind==="wrong ID")history=[user,c,{...out,call_id:"n2"}];if(kind==="orphan")history=[user,out];if(kind==="duplicate")history.push(c,out);
 if(kind==="tampered")history=[user,{...c,arguments:'{"changed":true}'},out];if(kind==="image")history=[user,c,{...out,output:[{type:"input_image",image_url:"fixture:withheld"}]}];
 if(kind==="remote DB")vi.stubEnv("DATABASE_URL","postgresql://db.invalid/unit_test");if(kind==="live mail")vi.stubEnv("ARGUS_TRANSPORT","live");if(kind==="production")vi.stubEnv("NODE_ENV","production");
 await expect(turn(cfg,history)).rejects.toThrow("GEMINI_TEST_");expect(send).toHaveBeenCalledTimes(1);
});
it.each(["unexpected","parallel","refusal","truncated","unknown usage"])("rejects invalid native outcome: %s",async kind=>{
 const cfg=scope(),f={functionCall:{name:kind==="unexpected"?"send_purchase":"read_request",args:{}}};
 const r=reply(kind==="parallel"?[f,f]:[f],kind==="refusal"?"SAFETY":kind==="truncated"?"MAX_TOKENS":"STOP");
 if(kind==="unknown usage")r.usageMetadata.totalTokenCount++;
 await expect(createGeminiWorkerAdapter(async()=>r)(cfg,[user])).rejects.toThrow("GEMINI_TEST_");
});
