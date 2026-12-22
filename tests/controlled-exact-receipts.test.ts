import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {excludeIncoming,pollTrial,stageSubject,trialRoute,type Lane,type TrialRoute} from "../src/lib/email/controlledMailTrial";

const marker="74".repeat(16),org="argus-mailtrial-exact",dsn="postgres://fixture@127.0.0.1/argus_mailtrial_exact", owner="owner@fixture.test", buyerId="<source.one@mail.fixture.test>",supplierId="<source.two@mail.fixture.test>",ref="[ARGUS-RFQ:"+"b".repeat(32)+"]",folder="NativeInboxSynthetic";
const route:TrialRoute={mode:"stage",tenant:org,marker,sales:"sales@fixture.test",procurement:"proc@fixture.test",buyer:owner,supplier:owner,sharedTestCorrespondent:true,exactIdTrial:true,gmailLabel:"EXACT_RECEIPTS_ONLY",graphFolder:"EXACT_RECEIPTS_ONLY",graphUser:"graph-principal",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+3600000).toISOString()};
const sales:Lane={id:"connection-sales",role:"SALES",provider:"GMAIL",address:route.sales},proc:Lane={id:"connection-proc",role:"PROCUREMENT",provider:"MICROSOFT365",address:route.procurement};
const manifest={tenant:org,marker,receipts:[{lane:"SALES",connection:sales.id,mid:buyerId},{lane:"PROCUREMENT",connection:proc.id,mid:supplierId}]};
const permit=(v:unknown)=>vi.stubEnv("ARGUS_CONTROLLED_MAIL_RECEIPTS",JSON.stringify(v));
const subject=stageSubject(route,"SALES",sales.address,owner,"synthetic"),quote=stageSubject(route,"PROCUREMENT",proc.address,owner,"RFQ "+ref);
const gm=(mid=buyerId)=>({id:"msg1",internalDate:String(Date.now()),labelIds:["INBOX"],payload:{headers:Object.entries({From:owner,To:sales.address,Subject:subject,"Message-ID":mid}).map(([name,value])=>({name,value}))}});
const graph=(mid=supplierId)=>({id:"msg2",internetMessageId:mid,conversationId:"sent-conversation",parentFolderId:folder,subject:quote,from:{emailAddress:{address:owner}},sender:{emailAddress:{address:owner}},toRecipients:[{emailAddress:{address:proc.address}}],ccRecipients:[],bccRecipients:[],receivedDateTime:new Date().toISOString()});
beforeEach(()=>{permit(manifest);vi.stubEnv("AUTH_SECRET","isolated-cursor-fake-value-35chars")});afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
it("requires a scoped per-connection receipt manifest, nonduplicated IDs, and explicit rule-less selection",async()=>{
 expect(trialRoute(org,JSON.stringify(route),dsn)).toEqual(route);expect(()=>trialRoute(org,JSON.stringify({...route,exactIdTrial:undefined}),dsn)).toThrow();
 const net=vi.fn();vi.stubGlobal("fetch",net);
 for(const value of [null,{...manifest,tenant:"other"},{...manifest,marker:"0".repeat(32)},{...manifest,receipts:[]},{...manifest,receipts:[manifest.receipts[0],manifest.receipts[0]]},{...manifest,receipts:[{...manifest.receipts[0],connection:proc.id}]},{...manifest,receipts:[{...manifest.receipts[0],mid:"*"}]}]){permit(value);await expect(pollTrial(route,sales,"mock",undefined,vi.fn(),vi.fn(),"body")).rejects.toThrow();}
 expect(net).not.toHaveBeenCalled();
});
it.each(["good","wrong metadata","ambiguous","pagination","absent"])("queries only the exact Gmail RFC ID, never a mailbox listing: %s",async(condition)=>{
 const urls:URL[]=[],native=vi.fn().mockResolvedValue({ok:true,ingested:true});vi.stubGlobal("fetch",vi.fn(async(url:any)=>{const u=new URL(url);urls.push(u);
 if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:sales.address});
 if(u.pathname.endsWith("/messages")){expect(u.searchParams.get("q")).toBe("rfc822msgid:"+buyerId);expect(u.searchParams.get("labelIds")).toBe("INBOX");expect(u.searchParams.get("maxResults")).toBe("2");return Response.json({messages:condition==="absent"?[]:condition==="ambiguous"?[{id:"msg1"},{id:"msg3"}]:[{id:"msg1"}],...(condition==="pagination"?{nextPageToken:"never-follow"}:{})});}
 expect(u.pathname).toMatch(/messages\/msg1$/);expect(u.searchParams.get("format")).toBe("metadata");return Response.json(gm(condition==="wrong metadata"?"<other@fixture.test>":buyerId));
 }));
 const run=pollTrial(route,sales,"mock",undefined,native,vi.fn(),"body");if(condition==="pagination"||condition==="ambiguous"){await expect(run).rejects.toThrow(/Ambiguous/);expect(native).not.toHaveBeenCalled();return;}
 const result=await run;expect(result.processed).toBe(condition==="good"?1:0);
 if(condition==="good"){expect(native).toHaveBeenCalledWith("msg1",buyerId);const n=urls.length;await pollTrial(route,sales,"mock",result.cursor,native,vi.fn(),"body");expect(urls).toHaveLength(n);expect(native).toHaveBeenCalledTimes(1);}else expect(native).not.toHaveBeenCalled();
});
it.each(["good","wrong id","wrong conversation","changed body envelope","absent","duplicate"])("Graph looks up only exact ID and requires a real issued conversation before body: %s",async(condition)=>{
 let bodies=0;const native=vi.fn().mockResolvedValue({ingested:true});const issued=vi.fn(async(_r:string,c:string)=>c==="sent-conversation");vi.stubGlobal("fetch",vi.fn(async(url:any)=>{const u=new URL(url);if(u.pathname.endsWith("/me"))return Response.json({id:route.graphUser,mail:proc.address});if(u.pathname.endsWith("/inbox"))return Response.json({id:folder});
 if(u.pathname.endsWith("/messages")){expect(u.pathname).toContain("/mailFolders/"+folder);expect(u.searchParams.get("$filter")).toBe("internetMessageId eq '"+supplierId+"'");expect(u.searchParams.get("$select")).not.toMatch(/body|attachment/i);const m={...graph(condition==="wrong id"?"<other@fixture.test>":supplierId),...(condition==="wrong conversation"?{conversationId:"never-issued"}:{})};return Response.json({value:condition==="absent"?[]:condition==="duplicate"?[m,m]:[m]});}
 expect(u.pathname).toContain("/mailFolders/"+folder+"/messages/msg2");bodies++;return Response.json({...graph(condition==="changed body envelope"?"<other@fixture.test>":supplierId),body:{content:"synthetic"}});
 }));
 const run=pollTrial(route,proc,"mock",undefined,vi.fn(),native,"id,body",issued);if(condition==="duplicate"){await expect(run).rejects.toThrow(/Ambiguous/);expect(bodies).toBe(0);return;}const result=await run;expect(result.processed).toBe(condition==="good"?1:0);expect(bodies).toBe(["good","changed body envelope"].includes(condition)?1:0);expect(native).toHaveBeenCalledTimes(condition==="good"?1:0);
});
it("excludes only a trial-marked controlled envelope or its exact reserved test RFC ID",()=>{
 const prod={...route,tenant:"live-mock",mode:"exclude" as const};const mid="<argus."+marker+".buyer."+"1".repeat(32)+"@fixture.test>";expect(excludeIncoming(prod,"SALES",owner,sales.address,"ordinary",mid)).toBe(true);expect(excludeIncoming(prod,"SALES",owner,sales.address,subject)).toBe(true);for(const [sender,to,m] of [[owner,sales.address,buyerId],["other@fixture.test",sales.address,mid],[owner,proc.address,mid],[owner,sales.address,mid.replace(".buyer.",".supplier.")]])expect(excludeIncoming(prod,"SALES",sender,to,"ordinary",m)).toBe(false);
});
