import {createHash,createPublicKey,verify} from "node:crypto";
import {z} from "zod";
import {ordinaryQuantityValue} from "./ordinaryQuantity";
// Offline verification with provisioned *public* keys using standard compact JWS
// (RFC 7515 + RFC 8037). This integration has no signing key or network access.
// A mailbox sender, web result, catalogue row, or model output cannot enroll an issuer.
const id=z.string().min(1).max(160),word=z.string().min(2).max(350).regex(/^[^\x00-\x1f<>@]+$/);
const int=z.number().int().min(1).max(1000000000),h=z.string().regex(/^[0-9a-f]{64}$/),amount=z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,4})?$/);
const dates={iat:z.number().int().positive(),nbf:z.number().int().positive(),exp:z.number().int().positive()};
const common={iss:id,sub:id,aud:id,jti:id,...dates};
const sku=z.string().regex(/^[a-z0-9][a-z0-9._/-]{1,80}$/i);
const catalogLine=z.object({wording:word,unit:z.string().min(1).max(20),productSku:sku,canonicalDescription:word,suppliers:z.array(z.object({supplierId:id,sellerSku:sku}).strict()).min(1).max(10)}).strict();
export const buyerCatalog=z.object({...common,version:z.literal(1),lines:z.array(catalogLine).min(1).max(200)}).strict();
const quoteLine=z.object({lineNo:z.number().int().min(1).max(1000),wording:word,sellerSku:sku,canonicalDescription:word,unit:z.string().min(1).max(20),quantity:int,available:int,moq:int,pack:int,unitPrice:amount,currency:z.string().regex(/^[A-Z]{3}$/),leadDays:z.number().int().min(0).max(365),deviations:z.literal("NONE")}).strict();
export const sellerQuote=z.object({...common,version:z.literal(1),sellerAddress:z.string().email().max(200),rfqRef:id,threadRef:id,quoteNumber:id,revision:int,leadBasis:z.literal("CALENDAR_DAYS_FROM_RECEIPT_OF_PO"),bodySha256:h,destination:word,paymentTerms:word,freight:z.literal("INCLUDED_IN_UNIT_PRICE"),duty:z.literal("INCLUDED_IN_UNIT_PRICE"),tax:z.enum(["INCLUDED_IN_UNIT_PRICE","EXPLICITLY_ZERO"]),completeDeliveredBasis:z.literal(true),lines:z.array(quoteLine).min(1).max(50)}).strict();
export type QuoteClaim=z.infer<typeof sellerQuote>;
// Ordinary provider-authenticated mail may independently bind a separate flat
// standard freight charge. The company-signed V1 verifier below deliberately
// remains on sellerQuote and never accepts this additional ordinary-mail schema.
const ordinaryExwFee=z.object({amount:z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/),currency:z.enum(["AED","USD","EUR","GBP","SAR","QAR","OMR","KWD","BHD"]),basis:word,statement:word,shipmentDeclaration:word,scope:word,payee:z.literal("supplier")}).strict();
// Keep the separately signed V1 contract immutable. Only ordinary verified
// MIME can carry authored dimensional quantities with up to 4 decimal places.
const ordinaryAmount=z.number().finite().positive().max(999_999_999);
const ordinaryLine=quoteLine.extend({sellerSku:sku.nullable(),quantity:ordinaryAmount,available:ordinaryAmount,moq:ordinaryAmount,pack:ordinaryAmount}).superRefine((line,ctx)=>{
 for(const field of ["quantity","available","moq","pack"] as const)if(!ordinaryQuantityValue(line[field],line.unit))ctx.addIssue({code:z.ZodIssueCode.custom,path:[field],message:"An exact supported dimensional quantity is required"});
});
const ordinaryDeliveredQuote=sellerQuote.extend({lines:z.array(ordinaryLine).min(1).max(50)}).strict();
export const ordinaryExwQuote=ordinaryDeliveredQuote.extend({version:z.literal(2),freight:z.literal("SEPARATE_PER_SHIPMENT"),tax:z.literal("EXPLICITLY_ZERO"),completeDeliveredBasis:z.literal(false),freightTerms:ordinaryExwFee}).strict();
export const ordinarySellerQuote=z.union([ordinaryDeliveredQuote,ordinaryExwQuote]);
export type OrdinaryQuoteClaim=z.infer<typeof ordinarySellerQuote>;
const pin=z.object({organizationId:id,purpose:z.enum(["BUYER_CATALOGUE","SUPPLIER_QUOTE"]),issuer:id,subject:id,kid:z.string().regex(/^[a-z0-9_-]{2,64}$/i),publicKey:z.object({kty:z.literal("OKP"),crv:z.literal("Ed25519"),x:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict(),validFrom:z.string().datetime(),validUntil:z.string().datetime()}).strict();
const header=z.object({alg:z.literal("EdDSA"),typ:z.enum(["argus-buyer-catalogue+jwt","argus-supplier-quote+jwt"]),kid:z.string().regex(/^[a-z0-9_-]{2,64}$/i)}).strict();
const kinds={BUYER_CATALOGUE:"argus-buyer-catalogue+jwt",SUPPLIER_QUOTE:"argus-supplier-quote+jwt"} as const;
const b64=(s:string)=>{if(!/^[A-Za-z0-9_-]+$/.test(s))throw Error();const b=Buffer.from(s,"base64url");if(!b.length||b.toString("base64url")!==s)throw Error();return b};
const json=(b:Buffer)=>JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b));
// The optional partner envelope is private. Only the authored business body may
// ever enter a model/tool packet. Refuse malformed or duplicated markers.
export function splitFirmEnvelope(s:string):{body:string;proof:string|null}|null {
 const lines=s.replace(/\r\n/g,"\n").trimEnd().split("\n"),idx=lines.findIndex(l=>/^\s*Commercial evidence JWS\s*:/i.test(l));
 if(idx===-1)return {body:s,proof:null};
 if(idx!==lines.length-1)return null;
 const m=/^Commercial evidence JWS: ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(lines[idx]);
 const body=lines.slice(0,idx).join("\n").trimEnd();return m&&m[1].length<=80000&&body?{body,proof:m[1]}:null;
}
export const bodySha=(s:string)=>createHash("sha256").update(s).digest("hex");
export function verifyCompanyEvidence<P extends keyof typeof kinds>(jws:string,purpose:P,organizationId:string,subject:string,at:Date,now=new Date()): (P extends "BUYER_CATALOGUE"?z.infer<typeof buyerCatalog>:QuoteClaim)|null {
 try{
  const registry=process.env.ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS??"";
  if(!registry||registry.length>200000||typeof jws!=="string"||jws.length>80000||!Number.isFinite(at.getTime())||!Number.isFinite(now.getTime())||at>now)return null;
  const [a,p,s,...extra]=jws.split(".");if(extra.length||!a||!p||!s||a.length>512)return null;
  const hd=header.parse(json(b64(a)));if(hd.typ!==kinds[purpose])return null;
  const pins=z.array(pin).max(400).parse(JSON.parse(registry)).filter(k=>k.organizationId===organizationId&&k.purpose===purpose&&k.subject===subject&&k.kid===hd.kid&&Date.parse(k.validFrom)<=at.getTime()&&Date.parse(k.validUntil)>now.getTime());
  if(pins.length!==1)return null;
  const key=createPublicKey({key:pins[0].publicKey,format:"jwk"}),sig=b64(s),payload=b64(p);
  if(key.asymmetricKeyType!=="ed25519"||sig.length!==64||!verify(null,Buffer.from(a+"."+p,"ascii"),key,sig))return null;
  const c=(purpose==="BUYER_CATALOGUE"?buyerCatalog:sellerQuote).parse(json(payload));
  if(c.iss!==pins[0].issuer||c.sub!==subject||c.aud!=="argus-procurement:"+organizationId||c.iat*1000>at.getTime()||c.nbf*1000>at.getTime()||c.nbf>=c.exp||c.iat>=c.exp||c.exp*1000<=now.getTime()||c.iat*1000<Date.parse(pins[0].validFrom))return null;
  return c as P extends "BUYER_CATALOGUE"?z.infer<typeof buyerCatalog>:QuoteClaim;
 }catch{return null}
}
