import {db} from "../db";
export async function isResponsesOwned(enquiryId:string){return !!await db.appSetting.findFirst({where:{key:"procurement.agent.run.v1:"+enquiryId},select:{key:true}})}
