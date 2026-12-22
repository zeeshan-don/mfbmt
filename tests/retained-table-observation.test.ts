import {afterEach, describe, expect, it, vi} from "vitest";
import path from "node:path";
import {readIntactTableObservation} from "../src/lib/workflow/retainedTableObservation";

const files=[{id:"intact",sha256:"a".repeat(64),sizeBytes:120,structure:"SINGLE_FRAME" as const},
  {id:"unverified",sha256:"b".repeat(64),sizeBytes:140,structure:"UNVERIFIED" as const}];
const diagnostic={version:1 as const,kind:"ATTACHMENT_INTEGRITY_UNVERIFIED" as const,enquiryId:"e",messageId:"m",contactId:"buyer",bodySha256:"c".repeat(64),files};
const stored=files.map(f=>({...f,messageId:"m",storagePath:f.id}));
describe("retained image observation is opt-in and non-commercial",()=>{
  afterEach(()=>vi.unstubAllEnvs());
  it("does not read storage when disabled, given a relative path, or an external URL",async()=>{
    const get=vi.fn();
    for(const value of ["","./eng.traineddata","https://example.invalid/eng.traineddata"]){
      vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",value);
      expect(await readIntactTableObservation(diagnostic,stored,get)).toBeNull();
    }
    expect(get).not.toHaveBeenCalled();
  });
  it("does not select a file by position, extension, or presumed role",async()=>{
    vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",path.resolve("eng.traineddata"));
    for(const altered of [[stored[1]], [stored[1],{...stored[0],messageId:"elsewhere"}],
      [stored[1],{...stored[0],sha256:stored[1].sha256}], [stored[1],{...stored[0],sizeBytes:1}]]){
      const get=vi.fn();expect(await readIntactTableObservation(diagnostic,altered,get)).toBeNull();expect(get).not.toHaveBeenCalled();
    }
  });
  it("rejects duplicate or missing source membership before accessing stored bytes",async()=>{
    vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",path.resolve("eng.traineddata"));
    for(const altered of [[files[0],files[0]], [files[0]], [files[0],{...files[1],id:files[0].id}]]){
      const get=vi.fn();expect(await readIntactTableObservation({...diagnostic,files:altered},stored,get)).toBeNull();expect(get).not.toHaveBeenCalled();
    }
  });
});