import {expect,it} from "vitest";
import {extractGasketCatalogRecords} from "../src/lib/sourcing/gasketCatalogRecords";
const url="https://maker.example.invalid/catalog";
const context="https://schema.org";
const roles=[
  ["Series","Pilot Gasket"],["NPS","1/2"],["DN","15"],["Pressure Class","300/600"],["Facing","RF"],
  ["Ring ID (in)","0.56"],["Ring OD (in)","2.13"],["Thickness (in)","0.175"],["Winding Strip Shape","V-shaped"],
  ["Winding Strip Material","316L SS"],["Filler","Flexible Graphite"],["Inner Ring Designation","IR"],
  ["Outer Centering Ring Designation","SG/IR"],["Standard","ASME B16.20"],
];
const fact=(name:string,value:unknown)=>({"@type":"PropertyValue",name,value});
const product=(sku="GK-SYN-101",cells=roles)=>({"@type":"Product",sku,additionalProperty:cells.map(([k,v])=>fact(k,v))});
const json=(script:unknown)=>'<script type="application/ld+json">'+JSON.stringify(script)+'</script>';
const whole=(markup:string)=>"<!doctype html><html><head></head><body>"+markup+"</body></html>";
const page=(data:unknown)=>whole(json({"@context":context,"@graph":Array.isArray(data)?data:[data]}));
const record=(data:unknown)=>extractGasketCatalogRecords(page(data),url);

it("collects only one explicit same-SKU schema Product, preserving role labels and dual class",()=>{
  const exact=product();
  const max=fact("Maximum Pressure (psi)","~1,480 psi max");
  const source=page({...exact,url:"/catalog/items/gk-syn-101",additionalProperty:[max,...exact.additionalProperty.reverse()]});
  const [result]=extractGasketCatalogRecords(source,url);
  expect(result).toEqual({skuRecordKey:"GK-SYN-101",
    capabilityText:["SKU: GK-SYN-101",...roles.map(([k,v])=>k.toUpperCase()+": "+v)].join("\n"),
    pressureMaxAsWritten:"~1,480 psi max"});
  expect(result.capabilityText).not.toMatch(/maximum|1,480/i);
  expect(record({...exact,additionalProperty:[fact("Pressure max","1480 psi max"),...exact.additionalProperty]}))
    .toMatchObject([{pressureMaxAsWritten:"1480 psi max"}]);
});

it("keeps variant records discrete, and never copies properties from their group or siblings",()=>{
  const first=product("GK-A");
  const second=product("GK-B",roles.map(([k,v])=>k==="Pressure Class"?[k,"600"]:[k,v]));
  const partial=product("GK-C",roles.slice(0,6));
  expect(record({"@type":"ProductGroup",additionalProperty:product().additionalProperty,hasVariant:[first,second,partial]})
    .map(r=>[r.skuRecordKey,r.capabilityText.match(/PRESSURE CLASS: (.+)/)?.[1]]))
    .toEqual([["GK-A","300/600"],["GK-B","600"]]);
  expect(record([product("GK-D",roles.slice(0,7)),product("GK-E",roles.slice(7))])).toEqual([]);
  expect(record({brand:product()})).toEqual([]);
});

it("rejects duplicate SKU mentions including partial, nested, mixed-type, or differently-cased shadows",()=>{
  const complete=product("SKU-Z9");
  for(const shadow of [product("SKU-Z9",roles.slice(0,2)),product("sku-z9"),
    {bystander:product("SKU-Z9")},{...product("SKU-Z9"),"@type":["Product","Thing"]},{...product(" SKU-Z9 ")}]) {
    expect(record([complete,shadow])).toEqual([]);
  }
  expect(extractGasketCatalogRecords(whole(json({"@context":context,...complete})+
    json({"@context":context,...product("SKU-Z9",roles.slice(0,3))})),url)).toEqual([]);
});

it.each([
  ["absent Standard",product("GK-11",roles.slice(0,-1))],
  ["borrowed ring material",product("GK-12",roles.map(([k,v])=>k==="Winding Strip Material"?["Material",v]:[k,v]))],
  ["repeated field with competing value",product("GK-13",[...roles,["Pressure Class","600"]])],
  ["array-valued class",{...product("GK-14"),additionalProperty:roles.map(([k,v])=>fact(k,k==="Pressure Class"?[300,600]:v))}],
  ["different ring units",{...product("GK-15"),additionalProperty:roles.map(([k,v])=>({...fact(k,v),...(k==="Ring ID (in)"?{unitText:"mm"}:{})}))}],
  ["pressure PSI substituted for flange rating",{...product("GK-16"),additionalProperty:roles.map(([k,v])=>({...fact(k,v),...(k==="Pressure Class"?{unitText:"psi"}:{})}))}],
  ["valueReference overrides a ring role",{...product("GK-17"),additionalProperty:roles.map(([k,v])=>({...fact(k,v),...(k==="Inner Ring Designation"?{valueReference:"SG"}:{})}))}],
  ["unknown remote context",{"@context":"https://external.example.invalid/context",...product("GK-18")}],
  ["offsite explicit product link",{...product("GK-19"),url:"https://external.example.invalid/sibling"}],
  ["documented JavaScript link",{...product("GK-20"),url:"javascript:0"}],
  ["multiline role value",product("GK-21",roles.map(([k,v])=>k==="Filler"?[k,v+"\nPTFE"]:[k,v]))],
])("refuses %s rather than inventing a qualified record",(_case,data)=>{
  expect(record(data)).toEqual([]);
});

it("ignores visible flat text, comments, HTML attribute strings and inert containers",()=>{
  const synthetic=json({"@context":context,...product()});
  for(const fragment of [
    "<p>SKU: GK-SYN-101 "+roles.flat().join(" ")+"</p>",
    "<!-- "+synthetic+" -->",
    "<div data-example='"+synthetic+"'></div>",
    "<template>"+synthetic+"</template>","<noscript>"+synthetic+"</noscript>",
    "<textarea>"+synthetic+"</textarea>","<svg>"+synthetic+"</svg>",
  ]) expect(extractGasketCatalogRecords(whole(fragment),url)).toEqual([]);
  expect(extractGasketCatalogRecords(whole("<!-- "+synthetic+" -->"+synthetic),url)).toHaveLength(1);
});

it("rejects malformed, ambiguous, externally loaded, or shortened LD rather than resynchronizing",()=>{
  const exact=JSON.stringify({"@context":context,...product()});
  for(const payload of [
    exact.replace('"sku":','"sku"'+" ".repeat(90)+':"OTHER", "sku":'),
    exact.replace('"name":"Series"','"name":"Filler","name":"Series"'),
    exact.replace('"sku"','"\\u0073ku":"OTHER","sku"'),
    exact.slice(0,-2),
  ]) expect(extractGasketCatalogRecords(whole('<script type="application/ld+json">'+payload+"</script>"),url)).toEqual([]);
  expect(extractGasketCatalogRecords(whole('<script type="application/ld+json" src="/offers">'+exact+"</script>"),url)).toEqual([]);
  expect(extractGasketCatalogRecords(whole('<script type="application/ld+json" type="text/plain">'+exact+"</script>"),url)).toEqual([]);
  expect(extractGasketCatalogRecords(page(product()).replace("</html>",""),url)).toEqual([]);
  expect(extractGasketCatalogRecords(page(product()).replace("</body>","a".repeat(390_000)+"</body>"),url)).toEqual([]);
});
