import {describe,expect,it} from "vitest";
import {currentMessageScope,decisiveCurrentIntent} from "../src/lib/ai/currentMessageIntent";
const route=(body:string)=>decisiveCurrentIntent({hasAttachments:true},currentMessageScope(body,"Re: dashboard","EMAIL"));
const past="\n-----Original Message-----\nPlease quote for 12 pipe clamps.";
describe("current reminders",()=>{
  it.each(["Gentle reminder.","Dear Sir,\nThis is a kind reminder regarding our request below.\nCould you please check whether you are able to offer the listed items."])
    ("routes an actual reminder to existing correspondence",body=>expect(route(body+past)).toMatchObject({classification:"FOLLOW_UP",isQuotationRequest:false}));
  it("does not turn an explicitly new request into an old reminder",()=>expect(route("Gentle reminder.\nPlease quote the extra 5 washers."+past)).toMatchObject({classification:"RFQ"}));
  it("does not interpret an inherited reminder as a current intent",()=>expect(route("FYI"+past+"\nGentle reminder.")?.classification).not.toBe("FOLLOW_UP"));
});
