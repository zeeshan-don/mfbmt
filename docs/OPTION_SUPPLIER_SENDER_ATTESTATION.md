# Sender identity for supplier option replies

A current Procurement delivery record and a matched supplier RFQ establish
correspondence, not that the expected supplier authored the message. Keep both
facts separate. Argus can capture a reply and retain its options as evidence,
but the current readers do not positively authenticate the exact supplier
mailbox for unattended commercial use.

| Current read path | What it provides | Stage D result |
|---|---|---|
| Gmail, delegated `gmail.readonly` | Native message/thread identifiers, an internal date, labels, and RFC message headers. No distinct contract for provider-attested external authorship; internal dates can reflect source dates for migrated mail. | `GMAIL_MESSAGE_API_NO_TRUSTED_SENDER_ATTESTATION` |
| Graph v1.0 mailbox delta, delegated `Mail.Read` | Message, conversation and receipt metadata and message-derived addressing/headers. No independent authentication provenance for the external sender. | `GRAPH_MAIL_READ_NO_TRUSTED_SENDER_ATTESTATION` |
| Anything else | No approved sender-attestation adapter. | `NO_APPROVED_SENDER_ATTESTATION_ADAPTER` |

Sources: [Gmail Message resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages),
[Graph message resource](https://learn.microsoft.com/en-us/graph/api/resources/message?view=graph-rest-1.0),
[RFC 8601, receiving trust boundary](https://www.rfc-editor.org/rfc/rfc8601.html#section-1.2).

A matching `From` or `Sender`, recipient, accepted inbox item, thread or
`In-Reply-To`, forwarding history, supplier-book verification, or passive spam
filter does not attest the author. Message headers (including
`Authentication-Results` and ARC headers) are not positive proof where the
adapter has no documented and verified separation of trusted receiving verdicts
from the message's own headers. Domain-level passes are not evidence of control
of the exact supplier mailbox or quote authority. A rule applied only on negative
signals must not be read as positive authentication on unknowns.

Microsoft's separate [Graph analyzedEmail security resource](https://learn.microsoft.com/en-us/graph/api/resources/security-analyzedemail?view=graph-rest-1.0)
does include structured authentication telemetry. Its
[read operation](https://learn.microsoft.com/en-us/graph/api/security-analyzedemail-get?view=graph-rest-1.0)
requires application `SecurityAnalyzedMessage.Read.All`; neither personal nor
work/school delegated credentials suffice. It is not this application’s inbox
reader. Adding it would need separately authorized permissions, verified tenant
and mailbox scope, and proof the same delivery and exact supplier principal are
covered. An Internet Message-ID or domain result alone would not satisfy that.
There is no new endpoint call, permission request, or entitlement change in this
patch.

The diagnostic records `nativeMailboxReceipt` separately from
`supplierAuthentication: "NOT_VERIFIED"` and its adapter-specific blocker.
Each line names independently verified supplier mailbox and SKU authority as
distinct prerequisites. The result is never promoted into a commercial offer;
CSV-only evidence and current nonbinding message behavior are unchanged.
