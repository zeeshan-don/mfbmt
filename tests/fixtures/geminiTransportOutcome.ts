// Fixed vocabulary only: never persist raw messages, options, credentials or bodies.
export function classifyGeminiTransportFailure(e:unknown,timedOut:boolean,hadHeaders:boolean):string {
 if(timedOut)return hadHeaders?"MODEL_BODY_TIMEOUT":"MODEL_TIMEOUT_BEFORE_HEADERS";
 if(hadHeaders)return "MODEL_RESPONSE_INTERRUPTED";
 const c=e&&typeof e==="object"&&"code" in e?e.code:null;
 if(c==="ECONNRESET")return "MODEL_CONNECTION_RESET";
 if(c==="ENOTFOUND"||c==="EAI_AGAIN")return "MODEL_DNS_FAILURE";
 if(c==="ECONNREFUSED")return "MODEL_CONNECTION_REFUSED";
 if(c==="ETIMEDOUT")return "MODEL_SOCKET_TIMEOUT";
 return "MODEL_NO_HTTP_RESPONSE";
}
