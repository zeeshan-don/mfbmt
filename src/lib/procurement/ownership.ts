import {db} from "../db";
import {requireTenantId} from "../tenant";
export async function isResponsesOwned(enquiryId:string){
 if(await db.appSetting.findFirst({where:{key:"procurement.agent.run.v1:"+enquiryId},select:{key:true}}))return true;
 const {ownsBoundNeutralSource}=await import("./caseTriage");
 return ownsBoundNeutralSource(db,await requireTenantId(),enquiryId);
}
