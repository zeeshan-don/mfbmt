/** Presence/routing diagnostics only. Never return an API key, environment value,
 * request/body, provider account or claim that a present credential is valid. */
export function nativeModelPreflight(role:"planner"|"governor",env:Readonly<Record<string,string|undefined>>=process.env):string[]{
 const c:string[]=[],rate=(v:string|undefined)=>!!v?.trim()&&Number.isFinite(Number(v))&&Number(v)>0&&Number(v)<=10000;
 if(env.ARGUS_RESPONSES_ENABLED!=="1")c.push(env.ARGUS_RESPONSES_ENABLED==="0"?"RESPONSES_EXPLICITLY_DISABLED":"RESPONSES_NOT_CONFIGURED");
 if(!env.ARGUS_RESPONSES_API_KEY?.trim())c.push("SOL_CREDENTIAL_NOT_SET");
 if(env.ARGUS_RESPONSES_MODEL!=="gpt-6.2-sol")c.push("SOL_MODEL_ROUTE_MISMATCH");
 if(!["low","medium","high","xhigh","max"].includes(env.ARGUS_RESPONSES_REASONING??"max"))c.push("SOL_REASONING_INVALID");
 if(!rate(env.ARGUS_RESPONSES_INPUT_USD_PER_M)||!rate(env.ARGUS_RESPONSES_OUTPUT_USD_PER_M))c.push("SOL_PRICING_NOT_CONFIGURED");
 if(role==="governor"){
  if(!env.ARGUS_CASE_GOVERNOR_KEY?.trim())c.push("ASTRA_CREDENTIAL_NOT_SET");
  if(!rate(env.ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M)||!rate(env.ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M))c.push("ASTRA_PRICING_NOT_CONFIGURED");
 }
 return c;
}
