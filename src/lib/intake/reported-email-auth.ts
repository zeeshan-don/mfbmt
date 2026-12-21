/** Keep only a reported negative result for the inbound safety check. No email
 * header is, by itself, an authorization to release content or send mail. */
type Header={name?:string|null;value?:string|null};
export function recordedAuthenticationFailure(headers?:readonly Header[]|null):Record<string,string>{
 const result:Record<string,string>={};
 for(const {name,value} of headers??[]){
  if(typeof name!=="string"||typeof value!=="string")continue;
  if(name.trim().toLowerCase()==="authentication-results"){
   const negative=value.match(/\b(?:spf|dkim|dmarc)\s*=\s*(?:fail|softfail|permerror|temperror)\b/i);
   if(negative)result["Authentication-Results"]=negative[0];
  }else if(name.trim().toLowerCase()==="received-spf"){
   const negative=value.trimStart().match(/^(?:fail|softfail|permerror|temperror)\b/i);
   if(negative)result["Received-SPF"]=negative[0];
  }
 }
 return result;
}
