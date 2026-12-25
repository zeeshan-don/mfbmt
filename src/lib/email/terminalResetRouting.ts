import type {SupplierReplyInput} from "../workflow/supplierReply";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {sha256} from "../crypto";
import {readTerminalResetIngress} from "./terminalResetReceipt";
import {readTerminalResetReply} from "./terminalResetReply";
// The reset receipt is an authoritative duplicate only for the exact authenticated
// resource already cleared by this tenant's owner. It runs before supplier, PO,
// buyer-acceptance or new-demand routing and never creates a new case.
export async function routeTerminalResetPacket(
  packet: SupplierReplyInput,
  original: { body: string; toAddress: string | null; internetMessageId: string | null; complete: boolean;
    rawAttachments: readonly {filename:string;buffer:Buffer}[]; rawComplete:boolean },
) {
  const organizationId = await requireTenantId();
  const attachments = (packet.attachments ?? []).map(a=>({
    filename: a.filename, sizeBytes: a.buffer.length, sha256: sha256(a.buffer),
  }));
  const rawComplete=original.rawComplete&&original.rawAttachments.length<=10&&
    original.rawAttachments.every(a=>a.buffer.length>0)&&
    original.rawAttachments.reduce((n,a)=>n+a.buffer.length,0)<=20*1024*1024;
  // Inert hash/size only, never a parser or a normal procurement admission.
  const rawAttachments=rawComplete?original.rawAttachments.map(a=>({
    filename:a.filename,sizeBytes:a.buffer.length,sha256:sha256(a.buffer),
  })):undefined;
  const result = await db.$transaction(tx=>readTerminalResetIngress(tx,{
    organizationId, connectionId: packet.nativeConnectionId, provider: packet.provider,
    role: packet.mailboxRole ?? "", mailboxAddress: packet.mailboxAddress ?? "",
    nativeId: packet.providerNativeReplyId, externalMessageId: packet.externalMessageId,
    internetMessageId: original.internetMessageId, threadId: packet.providerThreadId,
    from: packet.from, toAddress: original.toAddress, subject: packet.subject,
    body: original.body, bodyHtml: packet.bodyHtml, receivedAt: packet.receivedAt!,
    providerReceivedAt: packet.providerReceivedAt, complete: original.complete,
    providerAuthFailed: packet.providerAuthFailed, attachments,rawComplete,rawAttachments,
  }));
  if(result !== "none") return result;
  // A new reply can arrive after the old case was reset. Keep only its original
  // source under the authenticated mailbox; never reactivate commercial work.
  return readTerminalResetReply({...packet,internetMessageId:original.internetMessageId,sourcePacketComplete:original.complete});
}

