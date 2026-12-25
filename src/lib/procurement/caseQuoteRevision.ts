/**
 * Evidence-only guard for a current, explicit revision request. The caller has
 * already scoped authored text and attempted the provider's exact-quotation
 * correlation route. Finding this evidence is NOT permission to infer a quote
 * identity or send a reply. A mixed packet cannot be promoted as new demand
 * until its independent new-request evidence is separated/reconciled.
 */
export function authoredQuoteRevisionEvidence(body:string):string|null{
 const doc="(?:quote|quotation)";
 const modifiers="(?:(?:your|the|this|our|that|a|an|previous|earlier|existing|issued|current|original|last)\\s+){0,4}";
 const imperative=new RegExp("\\b(?:revise|amend|update)\\s+"+modifiers+doc+"\\b","i");
 const revised=new RegExp("\\b(?:please|kindly|could you|would you|can you|request(?:ing)?|need)\\s+(?:(?:send|provide|share|issue|submit)\\s+)?"+modifiers+"revised\\s+"+doc+"\\b","i");
 for(const raw of body.split(/\r?\n/)){
  const line=raw.trim();if(!line||line.length>400||/^>/.test(line))continue;
  for(const match of [imperative.exec(line),revised.exec(line)]){
   if(!match)continue;
   const before=line.slice(0,match.index);
   // Negative instructions and hypotheticals must not masquerade as a positive
   // revision request; the judgement of genuinely new requirements stays AI-led.
   if(/\b(?:do not|don['’]t|never|no need to|not to|without|whether to)\s*$/i.test(before))continue;
   if(/\b(?:if|unless)\b[^.!?;]{0,100}$/i.test(before))continue;
   // The matched literal is a bounded, exact authored substring; no product or
   // supplier identifiers are inferred here.
   return match[0];
  }
 }
 return null;
}