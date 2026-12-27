import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {nativeReadingPreview,provisionNativeReading,readVerifiedPausedSalesConsent,pausedSalesReadingPreview,provisionPausedSalesReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialConsentKey,nativeCommercialPreview,nativeCommercialTermsFromForm,provisionNativeCommercialConsent,readEffectiveNativePolicy,revokeNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";
import {saveSourcingPolicy} from "../src/lib/unattended/policy";
import {readWorkspaceAutomationReadiness} from "../src/lib/automation/workspaceReadiness";
import {setVerifiedOutreachPolicy,nativeSupplierOutreachSetup} from "../src/lib/procurement/durableOutreachOwner";
import {STANDING_OUTREACH_POLICY_KEY,standingOutreachPolicySchema,UNTIL_REVOKED_EXPIRY,activePreliminaryPolicy,activeReminderPolicy} from "../src/lib/procurement/durableOutreachGrant";

const tenant=<T>(id:string,fn:()=>Promise<T>)=>runWithTenant({organizationId:id,source:"test"},fn);
const fence=()=>{expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");};
async function workspace(){
 const organizationId=(await rawDb.organization.create({data:{slug:"commercial-consent-"+randomUUID(),name:"Controlled test company",address:"Fixture business address",defaultCurrency:"AED",quotationValidityDays:14}})).id;
 const u=await tenant(organizationId,()=>db.user.create({data:{organizationId,role:"OWNER",isActive:true,name:"Fixture owner",email:randomUUID()+"@test.invalid",passwordHash:"fixture"}}));
 return {id:u.id,organizationId,role:"OWNER"};
}
async function box(org:string,role:"SALES"|"PROCUREMENT",identity=role.toLowerCase()){
 const address=role.toLowerCase()+"@commercial-fixture.invalid";
 return tenant(org,()=>db.mailboxConnection.create({data:{organizationId:org,role,provider:"GMAIL",address,status:"CONNECTED",configJson:JSON.stringify({accountEmail:address,googleSubject:identity,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
}
const form=(stamp:string)=>{
 const data=new FormData();for(const [key,value] of Object.entries({commercialScope:stamp,authorizeCommercial:"yes",receivingLocation:"Controlled receiving point",supplierPayments:"NET 30\nPrepaid only",customerPayment:"NET 30",customerDelivery:"Delivered to named point",customerLocation:"Controlled customer destination",customerExtraDays:"2",customerValidityDays:"14",stockEnabled:"yes",stockPayment:"NET 30",stockDelivery:"Collection only",stockLocation:"Controlled warehouse",stockReadyDays:"3",stockValidityDays:"5",negotiationTiming:"yes",negotiationStart:"8",negotiationEnd:"17",negotiationInterval:"43200",negotiationMaxAge:"48"}))data.set(key,value);return data;
};

it("preserves independently audited reading/pause, binds commercial terms and exact mailboxes, rejects stale or foreign consent and revives no revoked legacy grant",async()=>{
 fence();const actor=await workspace(),foreign=await workspace(),org=actor.organizationId;
 await box(org,"SALES");await box(org,"PROCUREMENT");
 const policy=await tenant(org,()=>saveSourcingPolicy({outreachEnabled:false,paused:true},{id:actor.id,label:"Fixture owner"}));
 expect(policy.commercialWorkflow).toBe("OWNER_APPROVAL");
 const rule=await tenant(org,()=>db.pricingRule.create({data:{organizationId:org,scope:"GLOBAL",type:"PERCENT_MARKUP",value:12,isActive:true}}));
 expect(await nativeCommercialPreview(actor)).toBeNull();
 const reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
 const paused=await pausedSalesReadingPreview(actor);expect(paused?.status).toBe("AUTHORIZE");expect(await provisionPausedSalesReading(actor,paused!.stamp,true)).toBe("READY");
 const original=await tenant(org,()=>db.appSetting.findMany({where:{organizationId:org,key:{in:["procurement.agent.v1","procurement.reading-consent.v1","procurement.paused-sales-reading-consent.v1"]}},orderBy:{key:"asc"}}));
 const read=()=>tenant(org,()=>db.$transaction(tx=>readEffectiveNativePolicy(tx,org)));
 const first=await nativeCommercialPreview(actor);expect(first?.status).toBe("AUTHORIZE");expect(first?.activePricingRules).toBe(1);
 expect(await provisionNativeCommercialConsent({...actor,id:foreign.id},form(first!.stamp))).toBe("DENIED");
 const cross=form(first!.stamp);cross.set("organizationId",foreign.organizationId);expect(await provisionNativeCommercialConsent(actor,cross)).toBe("DENIED");
 const noPrice=form(first!.stamp);noPrice.set("customerValidityDays","0");expect(nativeCommercialTermsFromForm(noPrice)).toBeNull();
 const duplicated=form(first!.stamp);duplicated.append("customerPayment","Different terms");expect(nativeCommercialTermsFromForm(duplicated)).toBeNull();
 const badWindow=form(first!.stamp);badWindow.set("negotiationEnd","8");expect(nativeCommercialTermsFromForm(badWindow)).toBeNull();
 await tenant(org,()=>db.pricingRule.update({where:{id:rule.id},data:{value:13}}));
 expect(await provisionNativeCommercialConsent(actor,form(first!.stamp))).toBe("CHANGED");
 const current=await nativeCommercialPreview(actor);expect(await provisionNativeCommercialConsent(actor,form(current!.stamp))).toBe("READY");
 expect(await provisionNativeCommercialConsent(actor,form(current!.stamp))).toBe("READY");
 expect(await nativeCommercialPreview(actor)).toMatchObject({status:"READY"});
 expect(await read()).toMatchObject({allowCommercialData:true,allowFirmCommercialEvidence:true,allowProcurementDocuments:true,receivingLocation:"Controlled receiving point",permittedSupplierPaymentTerms:["NET 30","Prepaid only"],customerQuoteTerms:{validHours:336,extraDays:2},stockQuotationTerms:{readyInDays:3,validDays:5},negotiationWindow:{startHour:8,endHour:17,minIntervalMinutes:43200,maximumAgeHours:48}});
 expect(await tenant(org,()=>db.appSetting.findMany({where:{organizationId:org,key:{in:original.map(r=>r.key)}},orderBy:{key:"asc"}}))).toEqual(original);
 expect(await tenant(org,()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,org)))).not.toBeNull();
 expect(await tenant(org,()=>db.sourcingPolicy.findFirst({where:{organizationId:org}}))).toMatchObject({pausedAt:policy.pausedAt,outreachEnabled:false,purchasingEnabled:false,customerQuotingEnabled:false});
 expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);expect(await tenant(org,()=>db.approval.count())).toBe(0);expect(await tenant(org,()=>db.purchaseOrder.count())).toBe(0);
 expect(await tenant(org,()=>db.auditLog.count({where:{organizationId:org,action:"procurement.native_commercial_authorized"}}))).toBe(1);
 // The normal owner can edit already-active defaults directly; no revoke or
 // pause/unpause cycle, no widened mailbox or outreach permission.
 const editPreview=await nativeCommercialPreview(actor);expect(editPreview?.status).toBe("READY");
 const edit=form(editPreview!.stamp);edit.set("customerPayment","NET 45");edit.set("customerValidityDays","10");
 expect(await provisionNativeCommercialConsent({...actor,role:"STAFF"},edit)).toBe("DENIED");
 expect(await provisionNativeCommercialConsent(actor,edit)).toBe("READY");
 expect(await read()).toMatchObject({allowCommercialData:true,customerQuoteTerms:{payment:"NET 45",validHours:240,extraDays:2}});
 expect(await provisionNativeCommercialConsent(actor,form(editPreview!.stamp))).toBe("CHANGED");
 expect(await read()).toMatchObject({customerQuoteTerms:{payment:"NET 45",validHours:240}});
 expect(await tenant(org,()=>db.auditLog.count({where:{organizationId:org,action:"procurement.native_commercial_authorized"}}))).toBe(2);
 expect(await tenant(org,()=>db.sourcingPolicy.findFirst({where:{organizationId:org}}))).toMatchObject({pausedAt:policy.pausedAt,outreachEnabled:false});
 expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);
 expect(await tenant(org,()=>db.approval.count())).toBe(0);
 await tenant(org,()=>db.pricingRule.update({where:{id:rule.id},data:{value:14}}));expect(await read()).toMatchObject({allowCommercialData:false,allowFirmCommercialEvidence:false,allowProcurementDocuments:false});
 expect(await nativeCommercialPreview(actor)).toMatchObject({status:"REVIEW"});
 expect(await revokeNativeCommercialConsent(actor)).toBe(true);expect(await read()).toMatchObject({allowCommercialData:false});
 // Even if a historical explicit flag reappears and a new receipt is deleted, the
 // tenant's immutable authorization/revocation audit prevents permissive fallback.
 await tenant(org,()=>db.appSetting.deleteMany({where:{organizationId:org,key:nativeCommercialConsentKey}}));
 await tenant(org,()=>db.appSetting.updateMany({where:{organizationId:org,key:"procurement.agent.v1"},data:{value:JSON.stringify({...JSON.parse(original.find(r=>r.key==="procurement.agent.v1")!.value),allowCommercialData:true,allowFirmCommercialEvidence:true,allowProcurementDocuments:true})}}));
 expect(await read()).toMatchObject({allowCommercialData:false,allowFirmCommercialEvidence:false,allowProcurementDocuments:false});
 expect(await tenant(foreign.organizationId,()=>db.$transaction(tx=>readEffectiveNativePolicy(tx,org)))).toBeNull();
},60000);

it("extends an initially Sales-only reading receipt to a newly connected Procurement mailbox only through explicit owner review",async()=>{
 fence();const actor=await workspace(),org=actor.organizationId;await box(org,"SALES");
 const first=await nativeReadingPreview(actor);expect(first?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,first!.stamp,true)).toBe("READY");
 const before=await tenant(org,()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}}));
 expect(JSON.parse(before.value)).toMatchObject({allowSalesText:true,allowProcurementText:false,allowNonbindingRfq:false});
 await box(org,"PROCUREMENT");const extension=await nativeReadingPreview(actor);expect(extension).toMatchObject({status:"EXTEND_PROCUREMENT",procurement:"procurement@commercial-fixture.invalid"});
 expect(await provisionNativeReading(actor,first!.stamp,true)).toBe("CHANGED");
 await tenant(org,()=>db.sourcingPolicy.updateMany({where:{organizationId:org},data:{pausedAt:new Date()}}));
 expect((await nativeReadingPreview(actor))?.status).toBe("HELD");expect(await provisionNativeReading(actor,extension!.stamp,true)).toBe("HELD");
 expect(await tenant(org,()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}}))).toEqual(before);
 await tenant(org,()=>db.sourcingPolicy.updateMany({where:{organizationId:org},data:{pausedAt:null}}));
 const reviewed=await nativeReadingPreview(actor);expect(await provisionNativeReading(actor,reviewed!.stamp,true)).toBe("READY");
 const after=await tenant(org,()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}}));
 expect(JSON.parse(after.value)).toMatchObject({...JSON.parse(before.value),procurementMailbox:"procurement@commercial-fixture.invalid",allowProcurementText:true,allowNonbindingRfq:true,allowUnmatchedProcurementTriage:true});
 expect(await nativeReadingPreview(actor)).toMatchObject({status:"READY"});expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);
},60000);

it("one normal owner confirmation activates only bounded nonbinding RFQs and separately selected negotiation, without reviving a paused company",async()=>{
 fence();const actor=await workspace(),org=actor.organizationId;
 await box(org,"SALES");const proc=await box(org,"PROCUREMENT");
 await tenant(org,()=>saveSourcingPolicy({outreachEnabled:false,negotiationEnabled:false,followUpEnabled:false,maxNegotiationRounds:0,maxEnquiryExposureAed:2400},{id:actor.id}));
 await tenant(org,()=>db.pricingRule.create({data:{organizationId:org,scope:"GLOBAL",type:"PERCENT_MARKUP",value:12,isActive:true}}));
 const reading=await nativeReadingPreview(actor);expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
 const grant=()=>{const f=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:proc.id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"7",confirm:"yes",preliminaryOptions:"yes",negotiation:"yes",reminder:"yes",reminderDelayHours:"3",activateSupplierAutomation:"yes"}))f.set(k,v);return f;};
 const saved=()=>tenant(org,()=>db.appSetting.findFirst({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY}}));
 expect(await setVerifiedOutreachPolicy(actor,grant())).toMatchObject({ok:false,reason:"NEGOTIATION_TERMS_REQUIRED"});expect(await saved()).toBeNull();
 expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"NEEDS_AUTHORIZATION"});
 const current=await nativeCommercialPreview(actor);expect(await provisionNativeCommercialConsent(actor,form(current!.stamp))).toBe("READY");
 const missingDelay=grant();missingDelay.delete("reminderDelayHours");expect(await setVerifiedOutreachPolicy(actor,missingDelay)).toMatchObject({ok:false,reason:"INVALID_INPUT"});
 const excessiveDelay=grant();excessiveDelay.set("reminderDelayHours","13");expect(await setVerifiedOutreachPolicy(actor,excessiveDelay)).toMatchObject({ok:false,reason:"INVALID_INPUT"});
 expect(await saved()).toBeNull();
 const before=await tenant(org,()=>db.sourcingPolicy.findFirstOrThrow({where:{organizationId:org}}));
 expect(await setVerifiedOutreachPolicy(actor,grant())).toMatchObject({ok:true,enabled:true});
 const after=await tenant(org,()=>db.sourcingPolicy.findFirstOrThrow({where:{organizationId:org}}));
 expect(after).toMatchObject({outreachEnabled:true,followUpEnabled:true,negotiationEnabled:true,maxNegotiationRounds:1,customerQuotingEnabled:false,purchasingEnabled:false,commercialWorkflow:"OWNER_APPROVAL",pausedAt:null,version:before.version+1,maxEnquiryExposureAed:before.maxEnquiryExposureAed});
 expect(standingOutreachPolicySchema.parse(JSON.parse((await saved())!.value))).toMatchObject({enabled:true,mailboxConnectionId:proc.id,kinds:["RFQ_INITIAL","NEGOTIATION","REMINDER"],reminderDelayHours:3,maxRecipientsPerEnquiry:3,maxSendsPerEnquiry:6,maxSendsPerDay:30});
 expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"AUTHORIZED",negotiation:true,reminderDelayHours:3});
 expect(await readWorkspaceAutomationReadiness(actor)).toEqual({supplierOutreach:true,supplierNegotiation:true,supplierReminder:true,commercialDrafts:true,reading:true,modelConfigured:false});
 expect(await readWorkspaceAutomationReadiness({...actor,role:"STAFF"})).toBeNull();
 await tenant(org,()=>db.pricingRule.updateMany({where:{organizationId:org,isActive:true},data:{isActive:false}}));
 expect(await readWorkspaceAutomationReadiness(actor)).toEqual({supplierOutreach:true,supplierNegotiation:false,supplierReminder:true,commercialDrafts:false,reading:true,modelConfigured:false});
 const revoke=new FormData();revoke.set("mode","revoke");expect(await setVerifiedOutreachPolicy(actor,revoke)).toMatchObject({ok:true,enabled:false});
 const stopped=await saved();expect(JSON.parse(stopped!.value).enabled).toBe(false);
 expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"NEEDS_AUTHORIZATION"});
 await tenant(org,()=>db.sourcingPolicy.updateMany({where:{organizationId:org},data:{pausedAt:new Date()}}));
 expect(await setVerifiedOutreachPolicy(actor,grant())).toMatchObject({ok:false,reason:"AUTOMATION_PAUSED"});expect(await saved()).toEqual(stopped);
 expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"PAUSED"});
 expect(await tenant(org,()=>db.sourcingPolicy.findFirstOrThrow({where:{organizationId:org}}))).toMatchObject({customerQuotingEnabled:false,purchasingEnabled:false});
 expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);expect(await tenant(org,()=>db.approval.count())).toBe(0);
},60000);

it("requires explicit owner choice and matching audit for until-revoked authority; revocation stops both initial and reminder grants",async()=>{
 fence(); const actor=await workspace(),org=actor.organizationId;
 await box(org,"SALES"); const proc=await box(org,"PROCUREMENT");
 await tenant(org,()=>saveSourcingPolicy({outreachEnabled:true,negotiationEnabled:true,followUpEnabled:true,maxNegotiationRounds:1},{id:actor.id}));
 await tenant(org,()=>db.pricingRule.create({data:{organizationId:org,scope:"GLOBAL",type:"PERCENT_MARKUP",value:12,isActive:true}}));
 const reading=await nativeReadingPreview(actor);expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
 const current=await nativeCommercialPreview(actor);expect(await provisionNativeCommercialConsent(actor,form(current!.stamp))).toBe("READY");
 const request=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:proc.id,maxRecipientsPerEnquiry:"12",maxSendsPerEnquiry:"48",maxSendsPerDay:"1000",validDays:"30",confirm:"yes",preliminaryOptions:"yes",negotiation:"yes",reminder:"yes",reminderDelayHours:"12",activateSupplierAutomation:"yes"}))request.set(k,v);
 const saved=()=>tenant(org,()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY}}));
 const get=async()=>standingOutreachPolicySchema.parse(JSON.parse((await saved()).value));
 const preliminary=()=>tenant(org,()=>db.$transaction(tx=>activePreliminaryPolicy(tx,org)));
 const reminder=()=>tenant(org,()=>db.$transaction(tx=>activeReminderPolicy(tx,org)));
 expect(await setVerifiedOutreachPolicy(actor,request)).toMatchObject({ok:true,enabled:true});
 const fixed=await get();expect(fixed.untilRevoked).toBeUndefined();expect(Date.parse(fixed.expiresAt)-Date.parse(fixed.issuedAt)).toBe(30*86400000);
 expect(standingOutreachPolicySchema.safeParse({...fixed,expiresAt:UNTIL_REVOKED_EXPIRY}).success).toBe(false);
 // A database-only attempt to extend a timed grant cannot establish lifetime authority.
 const forged={...fixed,expiresAt:UNTIL_REVOKED_EXPIRY,untilRevoked:true};
 await tenant(org,()=>db.appSetting.updateMany({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY},data:{value:JSON.stringify(forged)}}));
 expect(await preliminary()).toBeNull();expect(await reminder()).toBeNull();expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"NEEDS_AUTHORIZATION"});
 request.set("duration","until-revoked");
 expect(await setVerifiedOutreachPolicy({...actor,role:"STAFF"},request)).toMatchObject({ok:false});
 expect(await setVerifiedOutreachPolicy(actor,request)).toMatchObject({ok:true,enabled:true});
 const ongoing=await get();expect(ongoing).toMatchObject({untilRevoked:true,expiresAt:UNTIL_REVOKED_EXPIRY,maxRecipientsPerEnquiry:12,maxSendsPerEnquiry:48,maxSendsPerDay:1000});
 expect(await preliminary()).not.toBeNull();expect(await reminder()).not.toBeNull();
 expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"AUTHORIZED",untilRevoked:true,negotiation:true,reminderDelayHours:12});
 const revoke=new FormData();revoke.set("mode","revoke");expect(await setVerifiedOutreachPolicy(actor,revoke)).toMatchObject({ok:true,enabled:false});
 expect(await preliminary()).toBeNull();expect(await reminder()).toBeNull();expect(await nativeSupplierOutreachSetup(actor)).toMatchObject({status:"NEEDS_AUTHORIZATION"});
 expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);
},60000);
