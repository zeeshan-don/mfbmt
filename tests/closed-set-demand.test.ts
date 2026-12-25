import {describe,expect,it} from "vitest";
import {closedSetTableId,conserveClosedSetDemand,closedSetCompatibilityHoldReason,closedSetQuantityHoldReason,reconcileClosedSetCount,isQuietClosedSetReview,type ClosedSetOrderAnchor} from "../src/lib/intake/closedSetDemand";
const proof:ClosedSetOrderAnchor={sourceDocumentId:"message-source",tableId:closedSetTableId,rowNumber:4,
  description:"Synthetic SS316 Screw with M6 Nut and M6 Washer",quantity:50000,unit:"set"};
const row={sourceKey:JSON.stringify([proof.sourceDocumentId,"body-schedule",4,4]),
  description:proof.description,quantity:proof.quantity,unit:proof.unit,
  procurementEvidence:{sourceDocumentId:proof.sourceDocumentId,rowNumber:4,tableId:closedSetTableId}};
const guesses=[
  {description:row.description,quantity:50000,unit:"set"},
  {description:"SS316 M6 screw, assumed hex head",quantity:50000,unit:"pcs"},
  {description:"M8 Nut (model contradicted buyer M6)",quantity:50000,unit:"pcs"},
  {description:"M6 Washer",quantity:50000,unit:"pcs"},
];
describe("closed source set conservation",()=>{
  it("preserves one source order even when AI returns parent plus three or children only",()=>{
    for(const candidateFanout of [guesses,guesses.slice(1),[]]){
      expect(conserveClosedSetDemand(proof,[row],candidateFanout))
        .toEqual({kind:"CONSERVED",rows:[row],inferred:[]});
    }
  });
  it("never publishes a guessed quantity for a source-held comma value",()=>{
    const withheld={...proof,quantity:null};
    expect(conserveClosedSetDemand(withheld,[{...row,quantity:null}],guesses.slice(0,1)))
      .toEqual({kind:"CONSERVED",rows:[{...row,quantity:null}],inferred:[]});
    expect(conserveClosedSetDemand(withheld,[row],guesses).kind).toBe("UNVERIFIED");
  });
  it("declines missing span, foreign lineage, duplicate rows or a contradictory role row",()=>{
    for(const bad of [[],[row,row],[{...row,description:row.description.replace("M6 Nut","M8 Nut")}],
      [{...row,procurementEvidence:{...row.procurementEvidence,sourceDocumentId:"wrong-message"}}],
      [{...row,sourceKey:JSON.stringify([proof.sourceDocumentId,"body-schedule",5,5])}]]){
      expect(conserveClosedSetDemand(proof,bad,guesses)).toEqual({kind:"UNVERIFIED",rows:[],inferred:[]});
    }
  });
  it("keeps distinct ordered rows when a one-set proof did not close mixed scope",()=>{
    const separateNut={...row,sourceKey:"separate-5",description:"M6 Nut",quantity:50,unit:"pcs"};
    const secondKit={...row,sourceKey:"separate-6"};
    expect(conserveClosedSetDemand(null,[row,separateNut,secondKit],guesses))
      .toEqual({kind:"ORDINARY",rows:[row,separateNut,secondKit],inferred:guesses});
  });
});

describe("closed set grouping and quiet review",()=>{
  const quantityHeld={rowNumber:4,description:proof.description,sheet:null,page:null,headers:[],components:[],
    quantity:null,quantityMethod:"unresolved" as const,unit:"set",
    fields:{quantity:{value:"50,000",address:"col 2, row 4"},unit:{value:"SET",address:"col 3, row 4"}},
    issues:["quantity_notation_ambiguous","quantity_missing_or_invalid"]};
  const english={quantityNotationBasis:"current_english_whole_count_grouping" as const,quantityIssue:null,quantity:50000,
    quantityLiteral:"50,000",unitLiteral:"SET",unit:"set" as const,rowNumber:4,description:proof.description};
  it("resolves only the exact authored grouped quantity cell and preserves literal evidence",()=>{
    const [repaired]=reconcileClosedSetCount(english,[quantityHeld]);
    expect(repaired).toMatchObject({quantity:50000,quantityMethod:"delimited_quantity",issues:[]});
    expect(repaired.fields.quantity.value).toBe("50,000");
    expect(repaired.fields.unit.value).toBe("SET");
    expect(quantityHeld.quantity).toBeNull();
  });
  it("does not restore ambiguous, inconsistent, duplicate or other rows",()=>{
    expect(reconcileClosedSetCount({...english,quantityNotationBasis:null,quantity:null,
      quantityIssue:"quantity_notation_ambiguous"},[quantityHeld])[0].quantity).toBeNull();
    expect(reconcileClosedSetCount({...english,quantity:50},[quantityHeld])[0].quantity).toBeNull();
    for(const rows of [[{...quantityHeld,rowNumber:9}],[{...quantityHeld,unit:"pcs"}],
      [{...quantityHeld,issues:[...quantityHeld.issues,"ambiguous_column_mapping"]}],
      [{...quantityHeld,fields:{...quantityHeld.fields,quantity:{address:"D4",value:"50"}}}],[quantityHeld,quantityHeld]]){
      expect(reconcileClosedSetCount(english,rows)).toBe(rows);
    }
  });
  const exact={proof,conserved:true,confirmedBuyer:true,noUnrelatedHold:true,
    issues:[closedSetCompatibilityHoldReason],items:[{...row,specSource:"EXTRACTED"}]};
  it("keeps both known source-closed compatibility and quantity holds quiet",()=>{
    expect(isQuietClosedSetReview(exact)).toBe(true);
    expect(isQuietClosedSetReview({...exact,proof:{...proof,quantity:null},
      issues:[closedSetCompatibilityHoldReason,closedSetQuantityHoldReason],
      items:[{...row,quantity:null,specSource:"EXTRACTED"}]})).toBe(true);
  });
  it("never suppresses unrelated notices, source mismatch, buyer uncertainty or existing owner edits",()=>{
    for(const scenario of [{...exact,noUnrelatedHold:false},{...exact,confirmedBuyer:false},{...exact,conserved:false},
      {...exact,issues:[closedSetCompatibilityHoldReason,"Another item needs review."]},
      {...exact,items:[{...row,quantity:50,specSource:"EXTRACTED"}]},
      {...exact,items:[{...row,specSource:"MANUAL"}]},
      {...exact,items:[{...row,specSource:"EXTRACTED",specConfirmedAt:new Date(0)}]},
      {...exact,items:[...exact.items,...exact.items]}]){
      expect(isQuietClosedSetReview(scenario)).toBe(false);
    }
  });
});
