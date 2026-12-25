import {describe,expect,it} from "vitest";
import {authoredQuoteRevisionEvidence} from "../src/lib/procurement/caseQuoteRevision";
describe("explicit authored unbound quote revision evidence",()=>{
 it.each([
 ["Please check your price and revise quotation.","revise quotation"],
 ["Kindly revise your earlier quotation for these rows.","revise your earlier quotation"],
 ["Please provide a revised quotation.","Please provide a revised quotation"],
 ["We also need new stock items. Please amend the existing quote.","amend the existing quote"]
 ])("recognizes the bounded current revision literal", (body,literal)=>expect(authoredQuoteRevisionEvidence(body)).toBe(literal));
 it.each([
 "Please quote our revised specification for 2 new bolts.",
 "Please provide a quotation for 8 washers.",
 "Do not revise quotation. Please quote new parts.",
 "Please quote 4 clamps.\n> Kindly revise quotation.",
 "If needed we will revise quotation.",
 "Thanks for your earlier quotation.",
 "We received a quotation.",
 "Please create a new revised-design drawing."
 ])("does not infer revision from fresh demand, negation, quoted history or weak context",body=>expect(authoredQuoteRevisionEvidence(body)).toBeNull());
});