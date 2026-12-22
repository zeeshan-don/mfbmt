import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";

const columns=["Line","Description","Quantity","Unit","Unit price","Currency"];
type Row=[number,string,number,string,number,string];

export async function makeCurrentOfficeQuote(format:"PDF"|"XLSX",rows:readonly Row[],formula=false):Promise<Buffer>{
 if(format==="XLSX"){
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Supplier offers");
  sheet.addRow(["Quotation"]);
  sheet.addRow(columns);
  for(const row of rows)sheet.addRow(row);
  if(formula)sheet.getCell("E3").value={formula:"1+1",result:2};
  return Buffer.from(await book.xlsx.writeBuffer());
 }
 const pdf=new PDFDocument({size:"A4",compress:false});
 const bytes=new Promise<Buffer>((resolve,reject)=>{
  const pieces:Buffer[]=[];
  pdf.on("data",(x:Buffer)=>pieces.push(x));pdf.on("end",()=>resolve(Buffer.concat(pieces)));pdf.on("error",reject);
 });
 pdf.fontSize(9).text("Quotation",40,70);
 const x=[40,74,302,361,405,480,555];
 const y=Array.from({length:rows.length+2},(_,k)=>120+k*30);
 for(const col of x)pdf.moveTo(col,y[0]).lineTo(col,y.at(-1)!).stroke();
 for(const line of y)pdf.moveTo(x[0],line).lineTo(x.at(-1)!,line).stroke();
 for(const [j,row] of [columns,...rows].entries())for(const [k,cell] of row.entries()){
  pdf.text(String(cell),x[k]+5,y[j]+8,{lineBreak:false});
 }
 pdf.end();
 return bytes;
}
