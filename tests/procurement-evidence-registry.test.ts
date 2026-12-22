import {it,expect,afterEach,vi} from "vitest";
import {generateKeyPairSync,sign} from "node:crypto";
import {verifyCompanyEvidence} from "../src/lib/procurement/firmEvidenceWire";
const encode=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString("base64url");
afterEach(()=>vi.unstubAllEnvs());
it("accepts a scope-registered current signed catalogue without giving mail or pricing authority to it",()=>{
 const k=generateKeyPairSync("ed25519"),now=new Date(),t=Math.floor(now.valueOf()/1000);
 const pin={organizationId:"ws-a",purpose:"BUYER_CATALOGUE",issuer:"fixture-erp",subject:"buyer@fixture.test",kid:"buyer-key1",publicKey:k.publicKey.export({format:"jwk"}),validFrom:new Date((t-3600)*1000).toISOString(),validUntil:new Date((t+3600)*1000).toISOString()};
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify([pin]));
 const c={iss:pin.issuer,sub:pin.subject,aud:"argus-procurement:ws-a",jti:"catalog-fixture-1",iat:t-15,nbf:t-20,exp:t+600,version:1,lines:[{wording:"SS BOLT 16X70",unit:"NOS",productSku:"B16X70",canonicalDescription:"Catalogue B16X70, approved material, thread and length",suppliers:[{supplierId:"vendor-1",sellerSku:"S-14"}]}]};
 const payload=encode(c),head=encode({alg:"EdDSA",typ:"argus-buyer-catalogue+jwt",kid:pin.kid}),j=head+"."+payload+"."+sign(null,Buffer.from(head+"."+payload),k.privateKey).toString("base64url");
 expect(verifyCompanyEvidence(j,"BUYER_CATALOGUE","ws-a",pin.subject,now,now)?.jti).toBe(c.jti);
 for(const [kind,org,principal,date] of [["SUPPLIER_QUOTE","ws-a",pin.subject,now],["BUYER_CATALOGUE","ws-b",pin.subject,now],["BUYER_CATALOGUE","ws-a","other@fixture.test",now],["BUYER_CATALOGUE","ws-a",pin.subject,new Date((t+601)*1000)]] as const)
  expect(verifyCompanyEvidence(j,kind,org,principal,now,date)).toBeNull();
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","[]");expect(verifyCompanyEvidence(j,"BUYER_CATALOGUE","ws-a",pin.subject,now,now)).toBeNull();
});
