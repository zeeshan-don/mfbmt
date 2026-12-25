import {buildIndustrialSpec,isServiceDescription} from "../catalog/industrialSpec";
import {isValveDescription,valveOperationFromLine,valvePoundPressureClass,valveTypeFromLine} from "../catalog/valveIntake";
import type {DemandRow} from "../intake/procurementTable";

/** A physical current workbook row, not a model's interpretation. Only clearly stated
 * values may become structured metadata. No unit, price, availability or match authority. */
export function workbookTechnicalFields(row:DemandRow, digest:string) {
 if(!isValveDescription(row.description)||isServiceDescription(row.description)||!/^[a-f0-9]{64}$/.test(digest))return undefined;
 const literal=(field:string)=>{const c=row.fields[field];if(!c||c.hidden||c.formula||c.value==null)return null;const v=String(c.value).trim();return v&&v.length<=160?v:null;};
 const simple=(field:string)=>{const v=literal(field),u=row.headers.find(h=>h.field===field)?.unit;return v?(u&&/^\d+(?:[./]\d+)?$/.test(v)?v+" "+u:v):null;};
 const primary=simple("size"),secondary=simple("secondarySize"),size=primary&&(!secondary||secondary===primary)?primary:null;
 const material=literal("material"),grade=literal("grade"),schedule=literal("schedule"),standard=literal("standard");
 const pressureRating=literal("pressureRating")??valvePoundPressureClass(row.description,row.unit);
 const attrs={valveType:valveTypeFromLine(row.description),operation:valveOperationFromLine(row.description),size,pressureClass:pressureRating,bodyMaterial:material,standard,endConnection:literal("endConnection"),testing:literal("certification")};
 if(!Object.values(attrs).some(Boolean))return undefined;
 const ref="workbook-row:"+row.rowNumber+":"+digest;
 const provenance=Object.fromEntries(Object.entries(attrs).filter(([,v])=>!!v).map(([k])=>[k,{source:"DOCUMENT_EXTRACTED" as const,ref}]));
 return {category:"Valves",size,material,grade,schedule,standard,pressureRating,industrialSpecJson:JSON.stringify(buildIndustrialSpec("Valves",attrs,{source:"EXTRACTED",attributeProvenance:provenance}))};
}
export type WorkbookTechnicalFields=NonNullable<ReturnType<typeof workbookTechnicalFields>>;
