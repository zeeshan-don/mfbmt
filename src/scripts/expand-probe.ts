import { extractEnquiry } from "../lib/ai/extract";

const lines = [
  "100 BOLTS M10x30 HEX HDG",
  "50 NUTS M10 HEX HDG",
  "100 N+W M10",
  "200 BOLT+NUT+WASHER M8",
  "75 BOLTS DOUBLE NUT DOUBLE WASHER M12",
  "30 THREADED ROD M10 x 3000mm",
  "10 FLAT WASHER M10",
  "10 SPRING WASHER M10",
  "5 HEX NUT M12",
  "20 ANCHOR BOLT M16",
  "15 U BOLT 1/2 inch",
  "40 MACHINE SCREW M6x20",
  "12 WING NUT M8",
  "8 LOCK NUT M10",
  "25 STUD BOLT M10x100",
  "60 BOLTS M8x25 SS304",
  "18 NUTS M8 SS304",
  "90 N & W M8",
  "120 BOLT+NUT+WASHER M6",
  "45 BOLTS DOUBLE NUT M10",
  "10 WASHERS M10 (DOUBLE)",
  "35 HEX BOLT M12x50",
  "22 NYLOC NUT M12",
  "14 FENDER WASHER M12",
  "50 ANCHOR M10",
  "80 BOLTS M10 (N+W)",
  "25 NUT+WASHER M12",
  "16 BOLT+NUT+WASHER M14",
  "70 BOLTS DOUBLE WASHER M8",
  "33 PLAIN BOLT M10",
];

const body = lines.map((l, i) => `${i + 1}. ${l}`).join("\\n");

async function main() {
  const result = await extractEnquiry({ text: `Please quote:\\n${body}`, subject: "RFQ", documents: [] });
  console.log("source:", result.source);
  console.log("items:", result.items.length);
  for (const it of result.items) {
    console.log(`- ${it.description} | qty=${it.quantity} | missing=${it.missingFields.join(",") || "-"}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
