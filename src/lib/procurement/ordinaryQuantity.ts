import {Prisma} from "@prisma/client";
import {procurementUnit} from "../catalog/procurementUnits";
import {unitDimension} from "../catalog/units";

const literal=/^\d{1,9}(?:\.\d{1,4})?$/;
const bounded=(n:number)=>Number.isFinite(n)&&n>0&&n<=999_999_999&&/^\d+(?:\.\d{1,4})?$/.test(String(n));
export function ordinaryQuantityValue(n:number,unit:string){
 if(!bounded(n))return false;
 if(Number.isInteger(n))return true;
 const normalized=procurementUnit(unit);
 return !!normalized&&["length","mass","volume","area"].includes(unitDimension(normalized));
}
/** Raw authored amount; never round and never infer an order unit. */
export function parseOrdinaryQuantity(text:string,unit:string){
 if(!literal.test(text))return null;
 const n=Number(text);
 return ordinaryQuantityValue(n,unit)&&new Prisma.Decimal(text).equals(new Prisma.Decimal(String(n)))?n:null;
}
export function ordinaryQuantityMatches(text:string,expected:number,unit:string){
 const parsed=parseOrdinaryQuantity(text,unit);return parsed!==null&&ordinaryQuantityValue(expected,unit)&&new Prisma.Decimal(String(parsed)).equals(new Prisma.Decimal(String(expected)));
}
/** Exact fully sourced amount, availability, MOQ and pack compatibility using
 * decimal arithmetic, not binary modulo or tolerance. */
export function ordinaryFullQuantityCompatible(quantity:number,available:number,moq:number,pack:number,unit:string){
 if(![quantity,available,moq,pack].every(v=>ordinaryQuantityValue(v,unit)))return false;
 const q=new Prisma.Decimal(String(quantity));
 return q.lte(new Prisma.Decimal(String(available)))&&q.gte(new Prisma.Decimal(String(moq)))&&q.mod(new Prisma.Decimal(String(pack))).isZero();
}
export function exactOrdinaryLineMinor(unitMinor:number,quantity:number){
 return new Prisma.Decimal(String(unitMinor)).times(String(quantity)).toDecimalPlaces(0,Prisma.Decimal.ROUND_HALF_UP).toNumber();
}
