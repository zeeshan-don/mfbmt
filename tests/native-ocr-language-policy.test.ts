import path from "node:path";
import {expect,it,vi} from "vitest";
import {nativeTableLanguagePath} from "../src/lib/workflow/retainedTableObservation";

it("selects only the tracked local language for default native OCR and explicitly authorized dedicated opt-in",()=>{
 const bundle=path.resolve("eng.traineddata");
 try{
  vi.stubEnv("OCR_PROVIDER",undefined);vi.stubEnv("OCR_LANG_PATH",undefined);vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",undefined);
  expect(nativeTableLanguagePath()).toBe(bundle);
  vi.stubEnv("OCR_PROVIDER","auto");expect(nativeTableLanguagePath()).toBe(bundle);
  vi.stubEnv("OCR_PROVIDER","none");expect(nativeTableLanguagePath()).toBeUndefined();
  vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",bundle);expect(nativeTableLanguagePath()).toBe(bundle); // scoped native opt-in, not generic reader
  for(const override of ["eng.traineddata","https://example.invalid/eng.traineddata","//remote/share/eng.traineddata",path.join(process.cwd(),"missing-fixture","eng.traineddata"),path.join(process.cwd(),"foreign-file.traineddata")]){
   vi.stubEnv("OCR_PROVIDER","auto");vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",override);
   expect(nativeTableLanguagePath(),override).toBeUndefined();
  }
  vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",undefined);
  vi.stubEnv("OCR_LANG_PATH",process.cwd());expect(nativeTableLanguagePath()).toBe(bundle);
  for(const generic of ["https://example.invalid","//remote/share","other",path.join(process.cwd(),"missing-fixture")]){
   vi.stubEnv("OCR_LANG_PATH",generic);expect(nativeTableLanguagePath(),generic).toBeUndefined();
  }
 }finally{vi.unstubAllEnvs();}
});
