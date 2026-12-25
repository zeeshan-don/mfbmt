import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {gmailAllowed,pollTrial,stageSubject,trialRoute,trialRoles,trialCursorKey,usesTrialGmailProcurement,type Lane,type TrialRoute} from "../src/lib/email/controlledMailTrial";
const marker="97".repeat(16),tenant="argus-mailtrial-dual",dsn="postgres://fixture@127.0.0.1/argus_mailtrial_dual",owner="owner@fixture.invalid",mid="<private.reply@fixture.invalid>",ref="[ARGUS-RFQ:"+"a".repeat(32)+"]",threadId="provider-thread-unique",inReplyTo="<issued.rfq@fixture.invalid>";
const route:TrialRoute={mode:"stage",tenant,marker,sales:"sales@fixture.invalid",procurement:"proc@fixture.invalid",buyer:owner,supplier:owner,sharedTestCorrespondent:true,exactIdTrial:true,procurementProvider:"GMAIL",gmailLabel:"EXACT_RECEIPTS_ONLY",graphFolder:"EXACT_RECEIPTS_ONLY",graphUser:"EXACT_RECEIPTS_ONLY",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+3600000).toISOString()};
const sales:Lane={id:"sales-conn",role:"SALES",provider:"GMAIL",address:route.sales},proc:Lane={id:"proc-conn",role:"PROCUREMENT",provider:"GMAIL",address:route.procurement},subject=stageSubject(route,"PROCUREMENT",proc.address,owner,"Synthetic reply "+ref);
const manifest={tenant,marker,receipts:[{lane:"PROCUREMENT",connection:proc.id,mid}]};
const metadata=()=>({id:"provider-msg-id",threadId,internalDate:String(Date.now()),labelIds:["INBOX"],payload:{headers:Object.entries({From:owner,Sender:owner,"Reply-To":owner,To:proc.address,Subject:subject,"Message-ID":mid,"In-Reply-To":inReplyTo}).map(([name,value])=>({name,value}))}});
beforeEach(()=>{vi.stubEnv("AUTH_SECRET","fixture-isolated-cursor-fake-secret");vi.stubEnv("ARGUS_CONTROLLED_MAIL_RECEIPTS",JSON.stringify(manifest))});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
it("permits only explicitly isolated dual Gmail stage and binds provider/role cursor",()=>{
 expect(trialRoute(tenant,JSON.stringify(route),dsn)).toEqual(route);expect(usesTrialGmailProcurement(route)).toBe(true);expect(trialRoles(route,[sales,proc])).toBe(true);
 expect(trialRoles(route,[sales,{...proc,provider:"MICROSOFT365"}])).toBe(false);
 for(const bad of [{...route,mode:"exclude"},{...route,exactIdTrial:undefined},{...route,sharedTestCorrespondent:undefined},{...route,graphUser:"not-a-sentinel"},{...route,graphFolder:"not-a-sentinel"}])expect(()=>trialRoute(tenant,JSON.stringify(bad),dsn)).toThrow();
 expect(()=>trialRoute(tenant,JSON.stringify(route),"postgres://fixture@external.invalid/argus_mailtrial_dual")).toThrow();
 expect(trialCursorKey(route,proc)).not.toBe(trialCursorKey({...route,procurementProvider:undefined},{...proc,provider:"MICROSOFT365"}));
 expect(trialCursorKey(route,sales)).not.toBe(trialCursorKey(route,proc));
});
it("accepts only exact procurement metadata with native thread/RFQ role and exact full-envelope pin",()=>{
 const m=metadata(),pin={threadId,subject,inReplyTo};
 expect(gmailAllowed(route,m,m.id,mid,"PROCUREMENT",pin)).toBe(true);
 expect(gmailAllowed(route,m,m.id,mid)).toBe(false);
 for(const bad of [{...m,threadId:undefined},{...m,threadId:"other-thread"},{...m,labelIds:["SENT"]},{...m,internalDate:"0"},{...m,id:"other-id"}])expect(gmailAllowed(route,bad,m.id,mid,"PROCUREMENT",pin)).toBeFalsy();
 for(const [key,val] of [["From","other@fixture.invalid"],["Sender","other@fixture.invalid"],["Reply-To","other@fixture.invalid"],["To",sales.address],["Subject",subject.replace(ref,"")],["Subject",subject.replace("SUPPLIER","BUYER")],["Message-ID","<other@fixture.invalid>"],["In-Reply-To","bad-id"],["In-Reply-To","<a@b.test> <c@d.test>"],["In-Reply-To","<other@fixture.invalid>"],["Subject","Re: Fwd: "+subject],["Subject","FW: "+subject]]){
  expect(gmailAllowed(route,{...m,payload:{headers:m.payload.headers.map(h=>h.name===key?{...h,value:val}:h)}},m.id,mid,"PROCUREMENT",pin)).toBeFalsy();
 }
 for(const key of ["Cc","Bcc","From","Sender","Reply-To","To","Subject","Message-ID","In-Reply-To"])expect(gmailAllowed(route,{...m,payload:{headers:[...m.payload.headers,{name:key,value:owner}]}},m.id,mid,"PROCUREMENT",pin)).toBeFalsy();
});
it.each(["good","wrong principal","unissued","wrong thread","wrong ref","ambiguous","pagination","missing callback","forwarded","missing reply header","invalid reply header"])("dual Gmail exact Procurement scope: %s",async(kind)=>{
 const urls:URL[]=[],native=vi.fn().mockResolvedValue({ok:true,ingested:true}),graph=vi.fn(),issued=vi.fn(async(_ref:string,t:string)=>kind!=="unissued"&&t===threadId&&_ref===ref);
 vi.stubGlobal("fetch",vi.fn(async(input:any)=>{const u=new URL(input);urls.push(u);expect(u.origin).toBe("https://gmail.googleapis.com");
  if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:kind==="wrong principal"?sales.address:proc.address});
  if(u.pathname.endsWith("/messages")){expect(u.searchParams.get("q")).toBe("rfc822msgid:"+mid);expect(u.searchParams.get("labelIds")).toBe("INBOX");expect(u.searchParams.get("maxResults")).toBe("2");return Response.json({messages:kind==="ambiguous"?[{id:"provider-msg-id"},{id:"other"}]:[{id:"provider-msg-id"}],...(kind==="pagination"?{nextPageToken:"never-follow"}:{})});}
  expect(u.pathname).toMatch(/messages\/provider-msg-id$/);expect(u.searchParams.get("format")).toBe("metadata");expect(u.searchParams.getAll("metadataHeaders")).toContain("In-Reply-To");
  const m=metadata();if(kind==="wrong thread")m.threadId="other-thread";if(kind==="wrong ref")m.payload.headers=m.payload.headers.map(h=>h.name==="Subject"?{...h,value:subject.replace(ref,"")}:h);if(kind==="forwarded")m.payload.headers=m.payload.headers.map(h=>h.name==="Subject"?{...h,value:"Re: FWD: "+subject}:h);if(kind==="missing reply header")m.payload.headers=m.payload.headers.filter(h=>h.name!=="In-Reply-To");if(kind==="invalid reply header")m.payload.headers=m.payload.headers.map(h=>h.name==="In-Reply-To"?{...h,value:"provider-native-id"}:h);return Response.json(m);
 }));
 const run=pollTrial(route,proc,"fixture",undefined,native,graph,"body",kind==="missing callback"?undefined:issued);
 if(["ambiguous","pagination","wrong principal"].includes(kind)){await expect(run).rejects.toThrow();expect(native).not.toHaveBeenCalled();return;}
 const result=await run;
 expect(result.processed).toBe(kind==="good"?1:0);expect(graph).not.toHaveBeenCalled();
 if(kind==="good"){expect(issued).toHaveBeenCalledWith(ref,threadId);expect(native).toHaveBeenCalledWith("provider-msg-id",mid,{threadId,subject,inReplyTo});const n=urls.length;await pollTrial(route,proc,"fixture",result.cursor,native,graph,"body",issued);expect(urls).toHaveLength(n);expect(native).toHaveBeenCalledTimes(1);}else expect(native).not.toHaveBeenCalled();
 expect(urls.every(u=>!u.pathname.includes("/history")&&!u.pathname.includes("/threads")&&!u.pathname.includes("/delta"))).toBe(true);
});
