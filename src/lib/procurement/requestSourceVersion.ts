import {createHash} from "node:crypto";
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
type Source={id:string;bodyHash:string|null;subject:string|null;rawMeta:string|null;bodyTablesJson?:string|null;attachments:readonly {id:string;sha256:string;sizeBytes:number}[]};
/** Every current-source reader pins the same exact ordered attachment manifest,
 * authored text hash and retained metadata. Include the provider-derived table
 * only when present; original plain-text/no-table hashes are byte-for-byte
 * unchanged. This is an identity check, not source extraction or permission. */
export function procurementRequestSourceVersion(m:Source):string{
 return hash(JSON.stringify([m.id,m.bodyHash,hash(m.subject??""),m.attachments.map(a=>[a.id,a.sha256,a.sizeBytes]),hash(m.rawMeta??""),...(m.bodyTablesJson?[hash(m.bodyTablesJson)]:[])]));
}