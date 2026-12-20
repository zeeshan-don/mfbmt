import {describe,expect,it} from "vitest";
import {closedSetTableId,conserveClosedSetDemand,type ClosedSetOrderAnchor} from "../src/lib/intake/closedSetDemand";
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
