/** Do not assume freight, currency or an arrival deadline when asking for a quote update. */
export const SUPPLIER_REMINDER_TERMS =
  "Please reply with unit prices and currency, available quantity and standard lead time for the requested lines. Include the pricing basis (supply-only or including delivery), and mark any line you cannot supply as declined.";

export const SUPPLIER_CLARIFICATION_TERMS =
  "For each line above, please confirm the unit price and currency, whether it is supply-only or includes delivery, availability, standard lead time and offer validity, or tell us if you cannot supply it. Please keep the line numbers and the reference in the subject.";

export const SUPPLIER_NEGOTIATION_TERMS =
  "For each line you still wish to supply, please confirm your best unit price on the same currency and delivery basis as your quote, available quantity, standard lead time, any express option and its cost, and offer validity. State any change in currency or delivery terms separately. If you cannot improve a line, confirm your existing price. If you cannot supply it, mark the line as declined.";
