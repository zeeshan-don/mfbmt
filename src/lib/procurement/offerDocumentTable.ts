import {parse} from "csv-parse/sync";

/** One immutable delimited quotation table, used both by DKIM source proof
 * and by the later stored-document verifier. No inferred delimiter, formula,
 * multiline cell (physical row offsets), extra/missing columns or discarded
 * record is allowed. All strings retain their literal original content. */
export function readDelimitedOfferMatrix(raw:Buffer,format:"CSV"|"TSV"):string[][]|null{
 if(!raw.length||raw.length>131072)return null;
 try{
  const text=new TextDecoder("utf-8",{fatal:true}).decode(raw);
  const matrix:unknown=parse(text,{bom:true,delimiter:format==="CSV"?",":"\t",relax_column_count:false,skip_empty_lines:false,max_record_size:12000});
  if(!Array.isArray(matrix)||matrix.length<2||matrix.length>151||!Array.isArray(matrix[0])||matrix[0].length<5||matrix[0].length>35)return null;
  const width=matrix[0].length;
  if(matrix.some(row=>!Array.isArray(row)||row.length!==width||row.some((s:unknown)=>typeof s!=="string"||s.length>500||/^[=+@]/.test(s.trim())||/[\x00-\x1f\x7f]/.test(s))))return null;
  return matrix as string[][];
 }catch{return null;}
}
