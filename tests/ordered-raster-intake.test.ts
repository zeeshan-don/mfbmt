import {describe, expect, it} from "vitest";

import path from "node:path";
import {env} from "../src/lib/env";

import sharp from "sharp";





import {orderedTableDeclaration} from "../src/lib/workflow/orderedPngTable";


const body="Please quote the 2 line items in the attached table: materials.png.";
describe("explicit orderable table request",()=>{
  it("accepts only a single current count and named PNG request",()=>{
    expect(orderedTableDeclaration(body)).toEqual({count:2,filename:"materials.png"});
    for(const bad of [body+"\nFor reference only.", "Please quote the attached table.",
      body+"\n> Please quote previous items.", "Please quote 200 here. "+body, body.replace("materials.png","notes.pdf")])
      expect(orderedTableDeclaration(bad)).toBeNull();
  });
});

const attachmentName="materials.png";
const dataPath=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
const originalOcr={provider:env.OCR_PROVIDER,path:env.OCR_LANG_PATH,languages:env.OCR_LANGUAGES};

