import { dec, money, type Dec } from "./money";

type ReceivableInvoice = {
  status: string;
  total: Dec;
  amountPaid: Dec;
};

/** Invoices that can actually accept a customer receipt from the order page. */
export function invoicesEligibleForReceipt<T extends ReceivableInvoice>(invoices: readonly T[]): T[] {
  return invoices.filter((invoice) =>
    ["ISSUED", "PARTIALLY_PAID"].includes(invoice.status) &&
    money(dec(invoice.total).minus(dec(invoice.amountPaid))).gt(0),
  );
}
