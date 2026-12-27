/**
 * Independently constrain the full authenticated authored response. The agent
 * determines speech-act intent from the issued quote and message; a bare
 * keyword does not suffice. Contextual short acceptance requires the exact
 * issued-quote parent or signed exact issued-subject, unique version token
 * and same provider thread receipt, not merely any earlier message in its thread.
 * Unknown words, new conditions, quoted documents and changed amounts remain
 * outside this deliberately narrow unconditional acceptance path.
 */
export function wholeIssuedQuoteAcceptance(body:string,quoteNumber:string,version:number,exactIssuedQuoteContext:boolean):boolean{
 if(!quoteNumber||!Number.isInteger(version)||version<1||body.length>800||/[\x00-\x08\x0b\x0c\x0e-\x1f<>@]/.test(body))return false;
 const plain=body.trim().replace(/\s+/g," ").toLowerCase();
 const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 const ref=escape(quoteNumber.toLowerCase())+"\\s+(?:v|revision\\s+)"+version;
 // Explicit exact version is adequate independently of direct thread parent.
 const explicit=new RegExp("^(?:(?:we|i) accept (?:quotation|quote) "+ref+" (?:in full )?as issued|(?:we|i) accept all (?:items, prices and terms|terms and prices) of (?:quotation|quote) "+ref+" as issued)[.!]?$","i");
 if(explicit.test(plain))return true;
 if(!exactIssuedQuoteContext)return false;
 // A complete, unconditional speech act only: no arbitrary suffix is ignored.
 // No price, date, revised quantity, condition, or attachment is introduced.
 const accepted="(?:(?:we|i) (?:accept|approve) (?:your|the) (?:quotation|quote|offer)(?: in full| as issued)?|(?:confirmed|approved|accepted)|(?:please|kindly) (?:proceed(?: with (?:the|our) order)?|arrange delivery))";
 // Permit equivalent punctuation between a complete acceptance and an
 // ordinary execution request. The entire authored text must still match;
 // a condition, changed quantity, price, date, or new delivery term cannot
 // be silently discarded. The caller has already verified issued context.
 const execution="(?:(?:please|kindly) )?(?:proceed(?: with (?:the|our) order)?|arrange delivery)";
 return new RegExp("^"+accepted+"(?:[.!]?|[.!;,]? +"+execution+"[.!]?)$","i").test(plain);
}
