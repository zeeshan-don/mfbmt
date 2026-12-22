import {it,expect} from "vitest";
import {classifyGeminiTransportFailure as classify} from "./fixtures/geminiTransportOutcome";
it.each([
 ["ECONNRESET",false,false,"MODEL_CONNECTION_RESET"],["ECONNRESET",true,false,"MODEL_TIMEOUT_BEFORE_HEADERS"],
 ["ETIMEDOUT",false,false,"MODEL_SOCKET_TIMEOUT"],["ENOTFOUND",false,false,"MODEL_DNS_FAILURE"],
 ["EAI_AGAIN",false,false,"MODEL_DNS_FAILURE"],["ECONNREFUSED",false,false,"MODEL_CONNECTION_REFUSED"],
 ["unknown",false,true,"MODEL_RESPONSE_INTERRUPTED"],["unknown",true,true,"MODEL_BODY_TIMEOUT"],
 ["private_error_value",false,false,"MODEL_NO_HTTP_RESPONSE"]
] as const)("classifies transport outcome without provider details %s/%s/%s",(code,timeout,headers,expected)=>{
 expect(classify({code,message:"do not retain raw provider messages"},timeout,headers)).toBe(expected);
});