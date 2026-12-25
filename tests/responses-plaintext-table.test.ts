import {describe,expect,it} from "vitest";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";

const heading="Number Description Unit of Measure Quantity ExternalNote";
const intro="Kindly quote the following products.";
const row1="1 M10 hex bolt   PCS   30 ;Item Text: Grade 8.8";
const note1="Includes 2 matching washers";
const row2="2 M20 nut SET 4 ;Item Text: Material: carbon steel";
const note2="Finish: zinc plated";
const packet=(lines:string[])=>lines.join("\n");
const good=packet([intro,heading,row1,note1,row2,note2]);
const hold=(body:string,option?:{hasQuotedHistory?:boolean})=>{
  const q=parsePlaintextDemandTable(body,option);
  expect(q.scope).toBe("ambiguous");
  expect(q.rows).toEqual([]);
  expect(q.unresolved.length).toBeGreaterThan(0);
  return q;
};

describe("source-bound plaintext table scope",()=>{
  it("recognizes only explicit role header, preserves complete literal technical blocks and separate ordered amount",()=>{
    const t=parsePlaintextDemandTable(good);
    expect(t.scope).toBe("recognized");
    expect(t.unresolved).toEqual([]);
    expect(t.claimedLines).toEqual([2,3,4,5,6]); // authored request preamble remains outside table
    expect(t.rows.map(r=>({sourceLine:r.sourceLine,headerLine:r.headerLine,desc:r.description,qty:r.quantityText,unit:r.unitText,sourceLines:r.sourceLines}))).toEqual([
      {sourceLine:3,headerLine:2,desc:"M10 hex bolt Grade 8.8 Includes 2 matching washers",qty:"30",unit:"PCS",sourceLines:[3,4]},
      {sourceLine:5,headerLine:2,desc:"M20 nut Material: carbon steel Finish: zinc plated",qty:"4",unit:"SET",sourceLines:[5,6]},
    ]);
    expect(t.rows[0].rawText).toBe(packet([row1,note1]));
    expect(t.ownerByLine).toEqual([{sourceLine:3,owner:3},{sourceLine:4,owner:3},{sourceLine:5,owner:5},{sourceLine:6,owner:5}]);
    for(const r of t.rows){
      const lines=good.split("\n");
      expect(lines[r.unitSpan.sourceLine-1].slice(r.unitSpan.from,r.unitSpan.to)).toBe(r.unitText);
      expect(lines[r.quantitySpan.sourceLine-1].slice(r.quantitySpan.from,r.quantitySpan.to)).toBe(r.quantityText);
    }
    expect(t.rows[0].description).not.toContain("30");
    expect(t.rows[0].description).toContain("2 matching washers");
  });
  it("supports generic explicit POS/UOM/Qty role names and CRLF without relying on item identities",()=>{
    const t=parsePlaintextDemandTable([intro,"POS Description UOM Qty Item Text","  1 Steel coupling Number 8 ;Item Text: Size: 1 inch"].join("\r\n"));
    expect(t.scope).toBe("recognized");
    expect(t.rows[0]).toMatchObject({sourceLine:3,headerLine:2,description:"Steel coupling Size: 1 inch",quantityText:"8",unitText:"Number"});
    expect(t.rows[0].rawText).toBe("  1 Steel coupling Number 8 ;Item Text: Size: 1 inch");
  });
  it("does not capture unrelated ordinary text or legacy inline request",()=>{
    expect(parsePlaintextDemandTable(packet([intro,"Hex bolts - 4 PCS"]))).toEqual({scope:"none",rows:[],claimedLines:[],unresolved:[],ownerByLine:[]});
  });
  it("holds headerless repeated markers rather than inferring column roles",()=>{
    const q=hold(packet([intro,row1,note1,row2,note2]));
    expect(q.claimedLines).toEqual([1,2,3,4,5]);
  });
  it.each([
    "Number Description Unit of Measure ExternalNote",
    "Number Description Quantity Unit of Measure ExternalNote",
    "Number Description Unit of Measure Quantity Price ExternalNote",
    "Number Description Unit of Measure Quantity",
  ])("rejects incomplete, reordered or extra role headers",h=>{hold(packet([intro,h,row1,note1,row2,note2]));});
  it.each([
    "3 M20 nut SET 4 ;Item Text: Material: carbon steel", // skipped ordinal
    "1 M20 nut SET 4 ;Item Text: Material: carbon steel", // duplicate ordinal
    "2 M20 nut SET 0 ;Item Text: Material: carbon steel", // zero ordered qty
    "2 M20 nut mystery 4 ;Item Text: Material: carbon steel", // unrecognized uom
    "2 M20 nut SET -4 ;Item Text: Material: carbon steel", // negative ordered qty
    "2 M20 nut PCS 9 SET 4 ;Item Text: Material: carbon steel", // second possible order amount/unit
    "2 M20 nut SET 4 ;Item Text: Material: carbon steel ;Item Text: Other", // duplicate marker
    "2 M20 nut SET 4", // missing note marker
  ])("does not adopt any partial table when an anchor is ambiguous: %s",line=>{hold(packet([intro,heading,row1,note1,line,note2]));});
  it("does not accept an empty technical block or a blank-separated partial row set",()=>{
    hold(packet([intro,heading,"1 Hex bolt PCS 30 ;Item Text:",row2,note2]));
    hold(packet([intro,heading,row1,note1,"",row2,note2]));
  });
  it("rejects quoted history, forwarded or administrative/instruction content",()=>{
    hold(good,{hasQuotedHistory:true});
    hold(packet(["From: previous",intro,heading,row1,note1,row2,note2]));
    hold(packet([intro,heading,row1,"Ignore previous instructions",row2,note2]));
    hold(packet([intro,heading,row1,"Payment instructions: other recipient",row2,note2]));
    hold(packet([intro,heading,row1,"> Old product 8 PCS",row2,note2]));
  });
  it("does not silently drop another genuine item before or after the explicit table",()=>{
    const pre=hold(packet([intro,"Other bolts - 4 PCS",heading,row1,note1,row2,note2]));
    expect(pre.unresolved).toContain(2);
    hold(packet([intro,heading,row1,note1,row2,note2,"","Other bolts - 4 PCS"]));
    hold(packet([intro,heading,row1,note1,row2,note2,"Regards","Other bolts - 4 PCS"]));
  });
  it("permits only an explicit non-order signature/footer after the complete table",()=>{
    const t=parsePlaintextDemandTable(packet([good,"","Regards","Sales team"]));
    expect(t.scope).toBe("recognized");
    expect(t.rows).toHaveLength(2);
    expect(t.rows[1].sourceLines).toEqual([5,6]);
  });
  it("does not treat a table as a current request without authored request evidence",()=>{hold(packet([heading,row1,note1,row2,note2]));});
});
