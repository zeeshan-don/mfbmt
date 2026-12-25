import {createHash,generateKeyPairSync,sign} from "node:crypto";
const enc=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString("base64url");
export function controlledPartners(org:string,buyer:string,seller:string){
 const buyerKeys=generateKeyPairSync("ed25519"),sellerKeys=generateKeyPairSync("ed25519");
 const roles={buyer:{subject:buyer,issuer:"fixture-customer-erp",purpose:"BUYER_CATALOGUE",type:"argus-buyer-catalogue+jwt",key:buyerKeys},seller:{subject:seller,issuer:"fixture-seller-quotation",purpose:"SUPPLIER_QUOTE",type:"argus-supplier-quote+jwt",key:sellerKeys}};
 const keys=Object.entries(roles).map(([kid,p])=>({organizationId:org,purpose:p.purpose,issuer:p.issuer,subject:p.subject,kid:"fixture-"+kid,publicKey:p.key.publicKey.export({format:"jwk"}),validFrom:new Date(Date.now()-86400000).toISOString(),validUntil:new Date(Date.now()+86400000).toISOString()}));
 function issue(role:keyof typeof roles,extra:object){const p=roles[role],t=Math.floor(Date.now()/1000),h=enc({alg:"EdDSA",typ:p.type,kid:"fixture-"+role}),b=enc({iss:p.issuer,sub:p.subject,aud:"argus-procurement:"+org,jti:role+"-document-r"+("revision" in extra?extra.revision:1),iat:t,nbf:t-1,exp:t+3600,version:1,...extra});
 return h+"."+b+"."+sign(null,Buffer.from(h+"."+b),p.key.privateKey).toString("base64url");}
 return {keys,issue};
}
// The controlled buyer ERP and the independent seller catalogue explicitly use
// these designated SKUs. These fixture descriptions are NOT inferred from the enquiry.
export const commercialSpec=["Stainless bolt fixture series A metric 16 by 70 grade A2-70 coarse 2 mm pitch", "Stainless self-locking nut fixture series B M16 grade A2-70 coarse 2 mm pitch", "Mild steel TAPPING bolt fixture series C full thread M20 by 40 grade 4.6", ...["20 by 70","16 by 60","12 by 50","18 by 80"].map(x=>"Mild steel paired nut and bolt set fixture series D metric "+x+" grade 4.6 zinc plated one assembly")];
export const textDigest=(s:string)=>createHash("sha256").update(s).digest("hex");
