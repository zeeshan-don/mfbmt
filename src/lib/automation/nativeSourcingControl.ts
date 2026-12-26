import type { Prisma } from "@prisma/client";
import { parseJson } from "../json";
import { WORKSPACE_AUTOMATION_SETTING_KEY } from "./workspaceControlsShared";

/** The standalone sourcing control is independent of mail consent. A missing
 * setting preserves existing native policy; an explicitly disabled or invalid
 * record never permits new automated supplier research. Callers still enforce
 * the tenant policy, pause, source authority and spending limits. */
export async function nativeSourcingEnabled(tx: Pick<Prisma.TransactionClient,"appSetting">, org: string) {
  const row = await tx.appSetting.findFirst({where:{organizationId:org,key:WORKSPACE_AUTOMATION_SETTING_KEY},select:{value:true}});
  return !row || parseJson<{sourcing?:unknown}|null>(row.value,null)?.sourcing === "auto";
}
