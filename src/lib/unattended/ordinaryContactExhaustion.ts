export type OrdinaryNoContact={version:1;scope:string;checkedAt:string};

/** A completed search disposition, not contact, product, price or approval evidence. */
export function readOrdinaryNoContact(value:unknown):OrdinaryNoContact|null {
 if(!value||typeof value!=="object"||Array.isArray(value))return null;
 const p=value as Partial<OrdinaryNoContact>;
 if(p.version!==1||typeof p.scope!=="string"||!/^[a-f0-9]{64}$/.test(p.scope)||
    typeof p.checkedAt!=="string"||!Number.isFinite(Date.parse(p.checkedAt))||
    new Date(p.checkedAt).toISOString()!==p.checkedAt)return null;
 return {version:1,scope:p.scope,checkedAt:p.checkedAt};
}

export const ordinaryNoContactDescription = "Argus checked the catalogue and did not verify a current supplier contact. Research leads are saved; this check did not send an RFQ.";
