import type {Prisma} from "@prisma/client";

/** A classified non-enquiry stays in its original message/case history, but
 * is not a procurement work item. Unknown, first-time and still-unclassified
 * senders are not excluded; neither are genuine closed procurement cases. */
export const procurementWorkListScope:Prisma.EnquiryWhereInput={
 NOT:{AND:[{classification:"BUSINESS_OTHER"},{status:"IGNORED"}]}
};
