import {AgentWireError} from "../../src/lib/procurement/responsesWire";
import {confirmedUnavailable,backoffMs,minuteDelay} from "./geminiFreePacing";
import {classifyGeminiTransportFailure} from "./geminiTransportOutcome";
import {request} from "node:https";
import {setTimeout as sleep} from "node:timers/promises";
import type {NativeRequest} from "./geminiWorkerAdapter";
/** Explicit opt-in, single run: the caller must first verify THIS key's
 * AI Studio project is Free (not paid or Payment required), then verify a
 * nonzero model quota. No environment file is loaded by this module. */
export function prepareGeminiFreeTransport(replyOnly=false){
 const flag="SYNTHETIC_FREE_PROJECT_VERIFIED",model="gemini-3.1-flash-lite";
 if(process.env.ARGUS_TEST_GEMINI_LIVE!==flag||process.env.ARGUS_TEST_GEMINI_MODEL_QUOTA!=="VERIFIED_FREE"||
    process.env.ARGUS_TRANSPORT!=="recording"||process.env.NODE_ENV!=="test"||
    process.env.WEB_SEARCH_PROVIDER!=="none"||process.env.EMAIL_INTAKE_PROVIDER!=="none"||
    process.env.AI_PROVIDER!=="none"||!process.env.NODE_OPTIONS?.includes("gemini-only-network.cjs")||
    !process.env.NODE_OPTIONS?.includes("private-env.cjs")||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Free-only synthetic test isolation required");
 const key=process.env.ARGUS_TEST_GEMINI_KEY;if(!key||!/^(?:AIza[A-Za-z0-9_-]{32,48}|AQ\.[A-Za-z0-9_.-]{30,400})$/.test(key))throw Error("Dedicated verified test key not supplied");
 const url=new URL("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent");let count=0,failed=false,firstDispatch=0,busy=false,retries=0,turn=0;const recent:{at:number;bound:number}[]=[];
 const receipt:{attempt:number;turn:number;startOffsetMs:number;backoffMs:number;http:number;tools:string[];tokens:number|null;requestId:string|null;elapsedMs:number;outcome:string}[]=[];
 return {receipt,send:async(body:NativeRequest):Promise<unknown>=>{
   if(failed||busy||count>=(replyOnly?16:24))throw Error("Single serial run stopped");busy=true;turn++;try{
   // This is the authorized test objective, not expected answers: no line, price, ID,
   // supplier, result, forced tool choice or owner approval is inserted.
   const objective="The owner wants a nonbinding negotiation for preliminary supplier proposals, followed by evidence-based customer pricing and separate draft approvals when the documents support them. If an exact customer acceptance arrives, prepare the supplier purchase for its separate owner approval. If evidence is insufficient, do not bypass the hold. Source line means the one-based physical position in the source, including headings; copy source literals exactly.";
   const data=JSON.stringify(replyOnly?{...body,systemInstruction:{parts:[...body.systemInstruction.parts,{text:objective}]}}:body);
   if(data.length>160000||data.includes("data:image")||data.includes("Commercial evidence JWS:")||/AIza[\w-]{30,}/.test(data)||data.includes(key))throw Error("Unsafe or oversized model input");
   const bound=Buffer.byteLength(data)+body.generationConfig.maxOutputTokens+512;firstDispatch ||= Date.now();
   for(;;){const now=Date.now(),wait=minuteDelay(recent,now,bound);
    if(count>=(replyOnly?16:24)||!Number.isFinite(wait)||now+wait+1000>firstDispatch+540000)throw new AgentWireError("SYNTHETIC_RUN_LIMIT",false);
    if(wait>0)await sleep(wait);const at=Date.now(),remainingMs=firstDispatch+540000-at;if(remainingMs<=1000)throw new AgentWireError("SYNTHETIC_RUN_DEADLINE",false);
    recent.push({at,bound});count++;let retryDelay:number|null=null;
    try{return await new Promise((resolve,reject)=>{
    const start=Date.now(),deadline=AbortSignal.timeout(Math.min(remainingMs,replyOnly?75000:30000));let settled=false;
    const rec={attempt:count,turn,startOffsetMs:Date.now()-firstDispatch,backoffMs:0,http:0,tools:[] as string[],tokens:null as number|null,requestId:null as string|null,elapsedMs:0,outcome:"IN_FLIGHT"};receipt.push(rec);
    const stop=(code:string)=>{if(settled)return;settled=true;rec.elapsedMs=Date.now()-start;rec.outcome=code;reject(new AgentWireError(code,false))};
    try{const req=request(url,{method:"POST",agent:false,rejectUnauthorized:true,headers:{"content-type":"application/json","x-goog-api-key":key,"content-length":Buffer.byteLength(data)},signal:deadline},res=>{
      const chunks:Buffer[]=[];let size=0;rec.http=res.statusCode??0;
      if(rec.http!==200&&(!replyOnly||rec.http!==503)){res.resume();stop("MODEL_HTTP_"+rec.http);return}
      res.on("data",(b:Buffer)=>{size+=b.length;if(size>600000){res.destroy();stop("MODEL_RESPONSE_TOO_LARGE")}else chunks.push(b)});
      res.on("aborted",()=>stop(classifyGeminiTransportFailure(null,deadline.aborted,true)));res.on("error",e=>stop(classifyGeminiTransportFailure(e,deadline.aborted,true)));
      res.on("end",()=>{try{const raw=JSON.parse(Buffer.concat(chunks).toString("utf8"));
       if(rec.http!==200){if(confirmedUnavailable(rec.http,res.complete,raw)&&count<16){const d=backoffMs(retries,res.headers["retry-after"],Date.now());if(d!==null&&Date.now()+d+1000<=firstDispatch+540000){retryDelay=d;rec.backoffMs=d;stop("CONFIRMED_HTTP_503_BACKOFF");return;}}stop("MODEL_HTTP_"+rec.http);return;}
       rec.requestId=typeof raw.responseId==="string"&&/^[\w.:-]{1,170}$/.test(raw.responseId)?raw.responseId:null;
       rec.tokens=typeof raw.usageMetadata?.totalTokenCount==="number"?raw.usageMetadata.totalTokenCount:null;
       rec.tools=(raw.candidates?.[0]?.content?.parts??[]).map((p:{functionCall?:{name?:string}})=>p.functionCall?.name).filter((s:unknown)=>typeof s==="string"&&/^[a-z_]{1,80}$/.test(s));
       if(!settled){settled=true;rec.elapsedMs=Date.now()-start;rec.outcome="RESPONSE_RECEIVED";resolve(raw)}}catch{stop("MODEL_RESPONSE_INVALID")}});
    });req.on("error",e=>stop(classifyGeminiTransportFailure(e,deadline.aborted,rec.http>0)));req.end(data);}catch(e){stop(classifyGeminiTransportFailure(e,deadline.aborted,rec.http>0));}
   });}catch(e){if(retryDelay===null)throw e;retries++;await sleep(retryDelay);}
   }
  }catch(e){failed=true;throw e;}finally{busy=false;}
 }};
}
