import { describe, expect, it } from "vitest";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { indexedBodyNoteConflicts } from "../src/lib/intake/indexedBodyNoteConflicts";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { classifyProcurementPacket, extractProcurementRows } from "../src/lib/intake/procurementPacket";

describe("reconcile source-bound item notes without changing the written request", () => {
  const bolt="BOLT;HEX,M24,80MM,CLASS 8.8";
  const boltNote="OVERALL LENGTH: 80 MM; THREAD LENGTH: 35 MM; BOLT,HEXAGONAL M24*70MM";
  const washer="WSHR;SPRING WASHER M20";
  const washerNote="MATERIAL GRADE: CL 8.8MATERIAL SPECIFICATION: DIN 127; SPRING WASHER M20GR.8";
  const packetBody=[
    "Please quote the following items.",
    "Number Description Unit of Measure Quantity ExternalNote",
    "1 "+bolt+" each 16 ;Item text:",boltNote,
    "2 "+washer+" each 23 ;Item text:",washerNote,
    "3 HEX BOLT M16X60 A4-80 each 29 ;Item text: HEX BOLT M16*60MM",
    "THREAD LENGTH: 30 MM",
    "4 WASHER SET SPHERICAL M14 each 30 ;Item text: 1 EA = 2 PC (WASHER AND SEAT)",
    "Best regards,",
  ].join("\r\n");

  it("keeps quantities and notes verbatim, clears a chosen value, and explains each local conflict",()=>{
    const proof=verifyBodySchedule(packetBody);
    if(proof.kind!=="verified") throw new Error("Expected source rows to prove");
    const id="email-source";
    const packet=classifyProcurementPacket([],{id,body:packetBody,subject:"RFQ"});
    packet.rows.push(...readDemandTable(proof.table,true).rows.map(row=>({
      ...row,sourceDocumentId:id,filename:"Email body",key:String(row.rowNumber),
    })));
    const {items,verification}=extractProcurementRows(packet,{verifiedAuthoredBodyDocumentId:id});
    expect(verification).toEqual([]);
    expect(items.map(item=>item.quantity)).toEqual([16,23,29,30]);
    expect(items[0]).toMatchObject({
      description:bolt,
      fastenerSpec:{lengthMm:null},
      rowReview:{flags:["technical_conflict:lengthMm"],reasons:[expect.stringContaining("70 mm and 80 mm")]},
      otherSpecs:{source_external_note:";Item text:\n"+boltNote},
    });
    expect(items[1]).toMatchObject({
      description:washer,grade:null,
      rowReview:{flags:["technical_conflict:grade"],reasons:[expect.stringContaining("8.8 and 8")]},
      otherSpecs:{source_external_note:";Item text:\n"+washerNote},
    });
    expect(items[2].fastenerSpec?.lengthMm).toBe(60);
    expect(items[2].procurementIssues).not.toContain("technical_conflict:lengthMm");
    expect(items[3].procurementIssues).not.toContain("technical_conflict:grade");
  });

  it.each([
    [bolt,"OVERALL LENGTH: 80 MM; THREAD LENGTH: 35 MM; BOLT, HEX M24×80 MM"],
    [bolt,"THREAD LENGTH: 35 MM; BOLT, HEX M20*65MM"],
    [bolt,"OVERALL LENGTH: 80 MM; previous length 70 mm per old label"],
    [bolt+" with washer","OVERALL LENGTH: 80 MM; BOLT, HEX M24*70MM"],
    ["HEX BOLT M24X65-1N+2W ASTM A325","BOLT M24 AND NUT; A563 AND F436"],
    [washer,"WASHER GRADE: 8; SEAT GRADE: 12"],
    [washer,"WASHER GRADE: CL8.8; SPRING WASHER M20GR.8.8"],
  ])("does not invent conflicts between dimensions, components, or equivalent spellings", (title,note)=>{
    expect(indexedBodyNoteConflicts(title,note)).toEqual([]);
  });

  it("preserves a joined grade token without confusing a literal 8A with 8",()=>{
    expect(indexedBodyNoteConflicts("WSHR;PLAIN M27","MATERIAL GRADE: 8AMATERIAL SPECIFICATION: DIN 125; GRADE: 8"))
      .toEqual([{field:"grade",reason:expect.stringContaining("8A and 8")}]);
  });
});

import {authoredBoltDescriptionConflict} from "../src/lib/intake/indexedBodyNoteConflicts";
describe("explicit overall length in a single source description",()=>{
 const base="Hex bolt M39 x 240 mm, overall length 240 mm; ";
 it("marks conflicting but equivalent labels apart",()=>{expect(authoredBoltDescriptionConflict(base+"item text: overall length 200 mm")).toMatchObject([{field:"lengthMm"}]);expect(authoredBoltDescriptionConflict(base+"overall length: 240.0 mm")).toEqual([]);});
 it.each(["THREAD LENGTH 80mm","washer overall length 200mm","M24 overall length 200mm","previous overall length 200mm","alternative overall length 200mm"])("doesn't compare sibling roles or prior values: %s",suffix=>expect(authoredBoltDescriptionConflict(base+suffix)).toEqual([]));
});
