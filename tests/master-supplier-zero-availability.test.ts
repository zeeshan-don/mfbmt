import {expect,it} from "vitest";
import {readOptionReplyRows} from "../src/lib/unattended/sourceOptionsReplyRows";
import type {OptionMember} from "../src/lib/unattended/sourceOptionsGroup";
const line:OptionMember={operationKey:"fixture",sourceLineKey:"source-1",lineId:"line-1",lineNo:1,description:"Copper pipe",requestedQuantity:12,requestUnit:"PCS",inventoryBasis:"MARKET_RESEARCH_NO_STOCK_CLAIM"};
const header="Line | Description | Quoted qty | Unit | Unit price | Currency | Available qty | MOQ | Deviations";
it("retains a supplier's explicit zero as out of stock, distinct from an unreported availability",async()=>{
 const parse=async(v:string)=>(await readOptionReplyRows(header+"\n1 | Copper pipe | 12 | PCS | 2.00 | AED | "+v+" | 1 | None",null,[line])).rows[0];
 const zero=await parse("0"),absent=await parse("");expect(zero?.rawCells[6]).toBe("0");expect(absent?.rawCells[6]).toBe("");
 expect(zero).toMatchObject({availableQty:0,unitPrice:2,currency:"AED",availabilityStatus:"ZERO_STATED",quantityStatus:"NO_AVAILABILITY",commerciallyUsable:false});expect(absent).toMatchObject({availableQty:null,availabilityStatus:"NOT_STATED",quantityStatus:"AVAILABILITY_UNCONFIRMED",commerciallyUsable:false});expect(await parse("No stock")).toMatchObject({availableQty:0,unitPrice:2,availabilityStatus:"NONE_DECLARED",quantityStatus:"NO_AVAILABILITY",commerciallyUsable:false});
});