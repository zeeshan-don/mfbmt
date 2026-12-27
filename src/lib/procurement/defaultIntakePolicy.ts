// Native is a routing default, not an authority to spend, send, or ignore a pause.
export const nativeIntakeEnabled = () => {
  const value = process.env.ARGUS_AGENT_FIRST_ENABLED;
  return value === undefined || value === "1";
};

type Setup = {
  sales: string | null; procurement: string | null; whatsapp: string | null;
  caseCalls: number; monthlyAed: number; monthlyTrackOnly?:boolean; research: boolean; outreach: boolean;
};

// Called by the authenticated owner setup action, never from sender-provided text.
// A later cancellation/revocation must not be overwritten by an inbound message.
export function deriveIntakePolicy(s: Setup) {
  const validMail = (v: string | null) => !!v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  const sales = validMail(s.sales) ? s.sales!.trim().toLowerCase() : null;
  const procurement = validMail(s.procurement) ? s.procurement!.trim().toLowerCase() : null;
  const wa = s.whatsapp && /^\d{5,30}$/.test(s.whatsapp) ? s.whatsapp : null;
  if ((!sales && !wa) || (sales && procurement === sales) || !Number.isFinite(s.monthlyAed) || s.monthlyAed < 0 || (!s.monthlyTrackOnly && s.monthlyAed === 0)) return null;
  const maxCalls = Number.isInteger(s.caseCalls) && s.caseCalls >= 1 && s.caseCalls <= 96 ? s.caseCalls : 24;
  return {
    enabled: true, processor: "OPENAI_RESPONSES", allowFirstContactTriage: true,
    agentFirst: {enabled: true, governor: true, maxCalls, maxUsd: s.monthlyTrackOnly?0.75:Math.min(0.75, s.monthlyAed / 4)},
    mailbox: sales ?? undefined, allowSalesText: !!sales, allowSalesDocuments: !!sales, allowSalesImages: !!sales,
    whatsAppNumberId: wa ?? undefined, allowWhatsAppText: !!wa, allowWhatsAppImages: !!wa,
    scopedOriginalsAtIntake: true,
    // Tool eligibility only, not a grant: dispatch still verifies the separate standing authority.
    procurementMailbox: procurement ?? undefined, allowProcurementText: !!procurement,
    // This is tool eligibility for the scoped mailbox, not authority to send. A later
    // owner outreach authorization must remain independently revocable, without
    // changing or invalidating the business-reading consent.
    allowNonbindingRfq: !!procurement, allowPublicResearch: s.research, publicSearchLimit: s.research ? 2 : undefined,
  };
}

// Only standalone request wording can scope one inspected original when the body is empty.
// Replies, revisions, acceptance and incidental mentions are not treated as new enquiries.
/** Context exclusion is separate from positive request wording. Harmless
 * project labels and varied English requests may be considered by Sol only
 * when the independent authoritative unpriced original proves a request
 * schedule. Unsupported scripts remain outside this narrow recovery proof. */
export function attachmentSubjectContextSafe(subject:string|null|undefined){
 const text=subject?.trim()??"";
 return text.length<=300&&!/[^\x20-\x7e\u2013\u2014\u2018\u2019\u201c\u201d]/.test(text)&&!/[<>@]/.test(text)&&!/^\s*(?:re|fw|fwd)\s*:/i.test(text)&&!/(?:https?:|www\.)|\b(?:previous|prior|old|revised|amend(?:ed|ment)?|reference|sample|invoice|purchase\s*order|order\s*confirmation|delivery\s*note|inventory|catalog(?:ue)?|price\s*list|stock\s*(?:report|statement|list|balance)|(?:supplier|vendor|seller)(?:['’]s)?\s+(?:quote|quotation|offer)|(?:our|final)\s+(?:quote|quotation|offer)|(?:quote|quotation|offer)\s+(?:received|from)|(?:quotation|offer)\s+attached|do\s*not|no\s+need|not\s+(?:an?\s+)?request|ignore|override|cancel(?:led|lation)?|accept(?:ed|ance)?|system\s+prompt|password|secret|credentials)\b/i.test(text);
}
export function attachmentRequestSubject(subject:string|null|undefined){
 if(typeof subject!=="string")return false;const text=subject.trim();
 if(!text||!attachmentSubjectContextSafe(text))return false;
 // Direct authored requests, including polite salutations and a neutral price
 // preference. This scopes one original only; source bytes, Sol disposition,
 // current mailbox/reading authority and exact commercial facts remain separate.
 const standalone=/^(?:(?:please|kindly)\s+)?(?:quote\s+(?:the\s+)?(?:following(?:\s+items?)?|attached(?:\s+(?:items?|workbook|spreadsheet|schedule|request))?)|request\s+for\s+(?:a\s+)?quotation|rfq)[.!:]?$/i;
 const scoped=/^(?:(?:dear\s+(?:sir|madam|team|all)|hello|hi)[,.!\s]+)?(?:please\s+|kindly\s+)?(?:quote(?:\s+us)?|(?:provide|send)\s+(?:us\s+)?(?:a\s+|your\s+)?quotation\s+for)\s+(?:(?:these|the|all(?:\s+the)?|all\s+these)\s+(?:following\s+|attached\s+)?(?:items?|products?|materials?|lines?|requirements?)|(?:the\s+|our\s+)?attached\s+(?:workbook|spreadsheet|schedule|file|table|boq|items?|products?|materials?))(?:\s+(?:at\s+(?:your|the)\s+(?:best|most\s+competitive)\s+(?:prices?|rates?)|with\s+(?:your|the)\s+best\s+(?:prices?|rates?)))?[.!:?]?$/i;
 return standalone.test(text)||scoped.test(text);
}

// Extend an old, affirmatively elected Responses policy only during authenticated normal
// onboarding. Do not overwrite explicit disables, change processor/mailboxes, or widen channel permissions.
export function upgradedIntakePolicy(previous:unknown, proposed:NonNullable<ReturnType<typeof deriveIntakePolicy>>){
 if(!previous||typeof previous!=="object"||Array.isArray(previous))return null;
 const p=previous as Record<string,unknown>;
 if(p.enabled!==true||p.processor!==proposed.processor||Object.hasOwn(p,"agentFirst"))return null;
 const salesBound=proposed.mailbox&&p.allowSalesText===true&&typeof p.mailbox==="string"&&p.mailbox.toLowerCase()===proposed.mailbox;
 const waBound=proposed.whatsAppNumberId&&p.allowWhatsAppText===true&&p.whatsAppNumberId===proposed.whatsAppNumberId;
 if((!salesBound&&!waBound)||(p.allowSalesText===true&&!salesBound)||(p.allowWhatsAppText===true&&!waBound))return null;
 return {...p,agentFirst:proposed.agentFirst}; // Existing grants are preserved, never broadened to automatic original reads.
}
