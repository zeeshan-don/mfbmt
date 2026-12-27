import type {Prisma} from "@prisma/client";
type Reader=Pick<Prisma.TransactionClient,"organization">;
type Budget={allowed:boolean;spentAed:number|null;reason?:string|null};
/**
 * Explicit MFBMT-only operator authorization. Default is the existing capped
 * behavior. Neither a tenant setting nor model or email content can enable it.
 * Controlled paid tests always keep their original monetary ceiling.
 */
export async function mfbmtTrackOnly(tx:Reader,org:string){
 const id=process.env.ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID;
 if(!id||org!==id||process.env.ARGUS_RESPONSES_OUTREACH_GRANT!==undefined||process.env.ARGUS_CONTROLLED_MAIL_ROUTE)return false;
 const o=await tx.organization.findUnique({where:{id:org},select:{slug:true,status:true}});
 return o?.slug==="mfbmt"&&o.status==="ACTIVE";
}
export function nativeBudgetAllows(b:Budget|null,trackOnly:boolean){
 return !!b&&(b.allowed||trackOnly&&b.reason==="AT_LIMIT"&&b.spentAed!==null&&Number.isFinite(b.spentAed));
}
