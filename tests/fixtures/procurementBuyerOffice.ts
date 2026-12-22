import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
const header=["Line","Product description","Quantity","Unit"];
const rows=[["1","Brass compression coupling M12","34","PCS"],["2","SS316 screw M6 with nut and washer","50,000","SET"]];
export async function makeDemandOffice(kind:string){const priced=kind==="doc-priced",formula=kind==="doc-formula",format:("CSV"|"PDF"|"XLSX")=kind==="doc-pdf"?"PDF":kind==="doc-xlsx"||formula?"XLSX":"CSV",table=[priced?[...header,"Unit price"]:header,...rows.map(row=>priced?[...row,"AED 47.50"]:row)];
 if(format==="CSV")return {format,mime:"text/csv",name:"source.csv",bytes:Buffer.from(table.map(r=>r.map(c=>'"'+c.replaceAll('"','""')+'"').join(",")).join("\r\n"))};
 if(format==="XLSX"){const book=new ExcelJS.Workbook(),ws=book.addWorksheet("Current RFQ");ws.addRows(table);if(formula)ws.getCell("C2").value={formula:"17+17",result:34};return {format,mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",name:"request.xlsx",bytes:Buffer.from(await book.xlsx.writeBuffer())};}
 const pdf=new PDFDocument({size:"A4",compress:false});const result=new Promise<Buffer>((ok,fail)=>{const p:Buffer[]=[];pdf.on("data",(x:Buffer)=>p.push(x));pdf.on("end",()=>ok(Buffer.concat(p)));pdf.on("error",fail);});
 pdf.fontSize(10).text("RFQ",40,70);const xs=[40,82,350,435,555],ys=[120,150,180,210];for(const x of xs)pdf.moveTo(x,120).lineTo(x,210).stroke();for(const y of ys)pdf.moveTo(40,y).lineTo(555,y).stroke();for(const [i,r] of table.entries())for(const [j,v] of r.entries())pdf.text(v,xs[j]+4,ys[i]+6,{lineBreak:false});pdf.end();return {format,mime:"application/pdf",name:"request.pdf",bytes:await result};
}
