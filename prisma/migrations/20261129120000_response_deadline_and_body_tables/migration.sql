-- Customer bid/quotation deadline is distinct from the requested delivery date.
ALTER TABLE "Enquiry" ADD COLUMN "responseDeadline" TIMESTAMP(3);
ALTER TABLE "Enquiry" ADD COLUMN "responseDeadlineEvidence" TEXT;

-- Structured tables from an HTML email body, preserving headers and rows.
ALTER TABLE "Message" ADD COLUMN "bodyTablesJson" TEXT;
