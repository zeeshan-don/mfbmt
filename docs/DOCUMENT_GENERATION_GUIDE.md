# Document generation guide

PDF and XLSX documents are commercial records only after the owner previews and approves the immutable version selected for sending. Do not attach editable schedules by default.

Current implementation evidence is limited to quotation PDF/XLSX generation and its existing tests. Supplier RFQ PDFs, purchase-order version PDFs, delivery notes and invoice PDFs must each be visually checked with one, ten and one-hundred line cases before they are marked live-ready. Arabic/RTL output additionally requires an embedded font with verified glyph coverage; built-in Helvetica is not sufficient.

Before release, retain the approved source record, generated file hash, version, preview evidence and outbound ledger entry together. A later regenerated document must create a new version, never replace a sent or approved commercial snapshot.
