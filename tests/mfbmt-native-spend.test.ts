import {afterEach, expect, it, vi} from "vitest";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "../src/lib/procurement/nativeSpend";
afterEach(()=>vi.unstubAllEnvs());
it("requires deployment-bound active MFBMT identity and excludes controlled runs",async()=>{
 const row={slug:"mfbmt",status:"ACTIVE"},lookup=vi.fn(async()=>row),tx={organization:{findUnique:lookup}} as never;
 vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);
 vi.stubEnv("ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID",undefined);expect(await mfbmtTrackOnly(tx,"a")).toBe(false);
 vi.stubEnv("ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID","a");expect(await mfbmtTrackOnly(tx,"b")).toBe(false);expect(lookup).not.toHaveBeenCalled();
 expect(await mfbmtTrackOnly(tx,"a")).toBe(true);row.slug="other";expect(await mfbmtTrackOnly(tx,"a")).toBe(false);row.slug="mfbmt";row.status="SUSPENDED";expect(await mfbmtTrackOnly(tx,"a")).toBe(false);row.status="ACTIVE";
 vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT","");expect(await mfbmtTrackOnly(tx,"a")).toBe(false);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE","test");expect(await mfbmtTrackOnly(tx,"a")).toBe(false);
});
it("allows only a priced monetary limit, not unknown rates, cost or unpriced requests",()=>{
 expect(nativeBudgetAllows({allowed:false,reason:"AT_LIMIT",spentAed:30},true)).toBe(true);
 expect(nativeBudgetAllows({allowed:false,reason:"AT_LIMIT",spentAed:30},false)).toBe(false);
 for(const b of [null,{allowed:false,reason:"AT_LIMIT",spentAed:null},{allowed:false,reason:"AT_LIMIT",spentAed:NaN},{allowed:false,reason:"NO_FX",spentAed:null},{allowed:false,reason:"UNVALUED_CALLS",spentAed:30}])expect(nativeBudgetAllows(b,true)).toBe(false);
});

it("applies the deployment-wide monthly accounting mode without relaxing explicit exceptions or controlled trials",()=>{
 vi.stubEnv("ARGUS_NATIVE_SPEND_TRACK_ONLY","1");vi.stubEnv("ARGUS_NATIVE_CAP_ORGANIZATION_IDS",undefined);
 vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);
 expect(nativeSpendTrackOnly("org_new")).toBe(true);expect(nativeSpendTrackOnly("org_ogs")).toBe(false);expect(nativeSpendTrackOnly("")).toBe(false);
 vi.stubEnv("ARGUS_NATIVE_CAP_ORGANIZATION_IDS","org_new,org_other");
 expect(nativeSpendTrackOnly("org_new")).toBe(false);expect(nativeSpendTrackOnly("org_other")).toBe(false);expect(nativeSpendTrackOnly("org_ogs")).toBe(true);
 vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT","");expect(nativeSpendTrackOnly("org_ogs")).toBe(false);
});
