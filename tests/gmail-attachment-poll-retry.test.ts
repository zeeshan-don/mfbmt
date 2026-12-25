import {afterEach,describe,expect,it,vi} from "vitest";
import {fetchPolledGmailAttachment,type GmailAttachmentPollRetry} from "../src/lib/email/gmailAttachmentPoll";

const attachment = (retry:GmailAttachmentPollRetry={remaining:1}) =>
  ({messageId:"provider-msg_1",attachmentId:"attached-2=",token:"fixture-access",retry});
const response=(status:number,after?:string)=>new Response(null,{status,headers:after===undefined?{}:{"Retry-After":after}});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});

describe("bounded Gmail attachment read retry",()=>{
 it.each([502,503,504])("repeats only one exact HTTP %i attachment GET on the same token and URL",async status=>{
   const mock=vi.fn<typeof fetch>().mockResolvedValueOnce(response(status)).mockResolvedValueOnce(response(200));
   vi.stubGlobal("fetch",mock);
   const input=attachment();
   expect((await fetchPolledGmailAttachment(input)).status).toBe(200);
   expect(input.retry.remaining).toBe(0);
   const url="https://gmail.googleapis.com/gmail/v1/users/me/messages/provider-msg_1/attachments/attached-2%3D";
   expect(mock).toHaveBeenCalledTimes(2);
   for(const args of mock.mock.calls) expect(args).toEqual([url,{method:"GET",headers:{Authorization:"Bearer fixture-access"},
     cache:"no-store",redirect:"error",signal:expect.any(AbortSignal)}]);
 });

 it.each([200,302,400,401,403,404,410,429,500])("does not retry HTTP %i",async status=>{
   const mock=vi.fn<typeof fetch>().mockResolvedValue(response(status));
   vi.stubGlobal("fetch",mock);
   expect((await fetchPolledGmailAttachment(attachment())).status).toBe(status);
   expect(mock).toHaveBeenCalledTimes(1);
 });

 it.each(["1","120","Wed, 21 Oct 2099 07:28:00 GMT","not a delay"])("does not shorten or invent Retry-After %s",async value=>{
   const mock=vi.fn<typeof fetch>().mockResolvedValue(response(503,value));
   vi.stubGlobal("fetch",mock);
   const a=attachment();
   expect((await fetchPolledGmailAttachment(a)).status).toBe(503);
   expect(a.retry.remaining).toBe(1);
   expect(mock).toHaveBeenCalledTimes(1);
 });

 it("never re-fetches an HTTP-200 attachment whose response body is malformed",async()=>{
   const mock=vi.fn<typeof fetch>().mockResolvedValue(new Response("not JSON",{status:200}));
   vi.stubGlobal("fetch",mock);
   const result=await fetchPolledGmailAttachment(attachment());
   await expect(result.json()).rejects.toThrow();
   expect(mock).toHaveBeenCalledTimes(1);
 });

 it("skips a retry when its original deadline has too little time left",async()=>{
   const clock=vi.spyOn(performance,"now").mockReturnValueOnce(0).mockReturnValueOnce(11_900);
   const mock=vi.fn<typeof fetch>().mockResolvedValue(response(503));
   vi.stubGlobal("fetch",mock);
   expect((await fetchPolledGmailAttachment(attachment())).status).toBe(503);
   expect(mock).toHaveBeenCalledTimes(1);
   clock.mockRestore();
 });

 it("one mailbox budget is shared across exact attachments; transport throws and retry timeout do not recurse",async()=>{
   const mock=vi.fn<typeof fetch>().mockResolvedValueOnce(response(503,"0"))
     .mockRejectedValueOnce(new DOMException("fixture deadline","TimeoutError"))
     .mockResolvedValueOnce(response(504))
     .mockRejectedValueOnce(new TypeError("fixture redirect/network error"));
   vi.stubGlobal("fetch",mock);
   const a=attachment();
   expect((await fetchPolledGmailAttachment(a)).status).toBe(503);
   expect((await fetchPolledGmailAttachment({...a,attachmentId:"second"})).status).toBe(504);
   await expect(fetchPolledGmailAttachment(attachment())).rejects.toThrow("fixture redirect/network error");
   expect(mock).toHaveBeenCalledTimes(4);
 });
});
