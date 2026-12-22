/** Entirely invented catalogue and request for the real-provider zero-cost experiment.
 * Not derived from an inbox or uploaded document. The existing worker and local
 * two-approval business assertions are intentionally shared with the recorded case. */
export const syntheticGeminiRows=[
 ["HEX BOLT M8X30",28],["HEX NUT M10",33],["FLAT WASHER M12",60],["HEX BOLT M12X50",72],
 ["SPRING WASHER M8",55],["HEX NUT M6",60],["HEX BOLT M10X45",18]
] as const;
export const syntheticGeminiSpecs=[
 "Zinc plated steel hex bolt M8 by 30 coarse pitch grade 8.8 test series A",
 "Zinc plated steel hex nut M10 coarse pitch grade 8 test series B",
 "Zinc plated steel flat washer M12 test series C",
 "Zinc plated steel hex bolt M12 by 50 coarse pitch grade 8.8 test series D",
 "Zinc plated steel spring washer M8 test series E",
 "Zinc plated steel hex nut M6 coarse pitch grade 8 test series F",
 "Zinc plated steel hex bolt M10 by 45 coarse pitch grade 8.8 test series G"
];
export const syntheticGeminiRequest="Please quote this synthetic training enquiry.\n\nRequest from Test Purchasing.\n\n"+syntheticGeminiRows.map(([d,q],i)=>(i+1)+". "+d+" - "+q+" NOS").join("\n\n");
