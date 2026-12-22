import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";

const { completeJson } = vi.hoisted(() => ({ completeJson: vi.fn() }));
vi.mock("../src/lib/ai/provider", () => ({
  aiStatus: () => ({ configured: true, provider:"openai", model:"test" }),
  completeJson,
  DATA_ONLY_RULE:"data-only",
}));
import { extractEnquiry } from "../src/lib/ai/extract";
import { env } from "../src/lib/env";

const original={base:env.AI_BASE_URL,provider:env.AI_PROVIDER,per:env.AI_VISION_TIMEOUT_MS,total:env.AI_VISION_TOTAL_TIMEOUT_MS};
beforeEach(()=>{
  vi.useFakeTimers();
  completeJson.mockReset();
  env.AI_PROVIDER="openai";
  env.AI_BASE_URL="http://127.0.0.1:11441/v1";
  env.AI_VISION_TIMEOUT_MS=30;
  env.AI_VISION_TOTAL_TIMEOUT_MS=100;
});
afterEach(()=>{
  vi.useRealTimers();
  env.AI_PROVIDER=original.provider;
  env.AI_BASE_URL=original.base;
  env.AI_VISION_TIMEOUT_MS=original.per;
  env.AI_VISION_TOTAL_TIMEOUT_MS=original.total;
});

const docs=["AAAA","BBBB","CCCC"].map((encoded,index)=>({
  id:"image-"+index, filename:"rfq-page-"+index+".png",kind:"image" as const,text:"",
  images:["data:image/png;base64,"+encoded],
}));
const data={rowCountSeen:1,rows:[{rowIndex:1,role:"REQUEST",description:"Qualified M12 DIN 933 hex bolt",
  quantity:16,rowText:"1 | Qualified M12 DIN 933 hex bolt | 16 PCS",
  attributes:{unit:{value:"PCS",evidence:"PCS"}},unsure:false}],unreadableParts:[],notes:null};

/** Model a single-slot provider. Its own call timer starts at enqueue (not at
 * actual model start). Caller serializing work prevents this queue-time loss.
 * All timing is virtual; this mock posts no requests and reads no files.
 */
function fixture(duration:number,providerLimit=1) {
  const started:number[]=[];
  const completed:number[]=[];
  let waiting=0,peakWaiting=0,availableAt=Date.now();
  completeJson.mockImplementation(({timeoutMs,signal}:{timeoutMs:number;signal:AbortSignal})=>new Promise(resolve=>{
    const n=started.length;
    started.push(n);
    peakWaiting=Math.max(peakWaiting,++waiting);
    const received=Date.now();
    const begins=providerLimit===1 ? Math.max(received,availableAt) : received;
    const finishes=begins+duration;
    if(providerLimit===1) availableAt=finishes;
    function settle(result:unknown) {
      clearTimeout(success); clearTimeout(timeout);
      signal.removeEventListener("abort",abort);
      waiting--;
      resolve(result);
    }
    function abort(){settle({ok:false,error:"Packet deadline reached"});}
    const success=setTimeout(()=>{completed.push(n);settle({ok:true,data,providerModel:"mock-pixel-model"});},finishes-received);
    const timeout=setTimeout(()=>settle({ok:false,error:"Request timed out while queued"}),timeoutMs);
    signal.addEventListener("abort",abort,{once:true});
  }));
  return {started,completed,peak:()=>peakWaiting};
}
async function extract(d=docs.slice(0,2)){
  const pending=extractEnquiry({text:"Please quote the attached images.",documents:d},{force:true,blindVisionRead:true});
  await vi.runAllTimersAsync();
  return pending;
}

describe("image requests on a single-slot loopback provider",()=>{
  it.each(["http://127.0.0.1:11441/v1","http://[::1]:11441/v1","http://localhost:11441/v1"])(
    "does not spend a later page's request deadline waiting behind the first page at %s",async base=>{
      env.AI_BASE_URL=base;
      const mock=fixture(20);
      const result=await extract();
      expect(mock.started).toEqual([0,1]);
      expect(mock.peak()).toBe(1);
      expect(mock.completed).toEqual([0,1]);
      expect(result.vision?.sourceReads?.map(x=>x.complete)).toEqual([true,true]);
    });
  it("keeps remote-host parallelism and does not mistake a lookalike hostname for loopback",async()=>{
    env.AI_BASE_URL="https://localhost.example.invalid/v1";
    const mock=fixture(20,3);
    const result=await extract(docs);
    expect(mock.peak()).toBe(3);
    expect(result.vision?.sourceReads?.map(x=>x.complete)).toEqual([true,true,true]);
  });
  it("reproduces cancellation before execution when a parallel host has only one slot",async()=>{
    env.AI_BASE_URL="https://compatible.example.invalid/v1";
    const mock=fixture(20);
    const result=await extract();
    expect(mock.started).toEqual([0,1]);
    expect(mock.peak()).toBe(2);
    expect(mock.completed).toEqual([0]);
    expect(result.vision?.sourceReads?.map(x=>x.complete)).toEqual([true,false]);
  });
  it("keeps the packet deadline and never starts later originals after it fires",async()=>{
    env.AI_VISION_TOTAL_TIMEOUT_MS=35;
    const mock=fixture(20);
    const result=await extract(docs);
    expect(mock.started).toEqual([0,1]);
    expect(mock.completed).toEqual([0]);
    expect(result.vision?.sourceReads?.map(x=>x.complete)).toEqual([true,false]);
    expect(result.extraction.unreadableParts.join(" ")).toMatch(/time limit/i);
  });
  it("does not turn serialization into a larger single-request budget",async()=>{
    const mock=fixture(40);
    const result=await extract(docs.slice(0,1));
    expect(mock.started).toEqual([0]);
    expect(mock.completed).toEqual([]);
    expect(result.vision?.sourceReads?.[0]?.complete).toBe(false);
  });
});
