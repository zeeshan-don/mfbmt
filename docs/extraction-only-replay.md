# One-time extraction-only re-read

The ordinary Retry action is not a no-send control. The separate **Review the one-time re-read without sending** control appears only on the armed enquiry's Products tab, only for an active workspace owner, and only while the approved source and paused-workflow conditions still match.

The private server environment key `ARGUS_EXACT_ENQUIRY_REPLAY` is absent by default. A separately authorized operator can configure one narrowly scoped JSON value with the internal workspace ID, enquiry ID, linked inbound Message ID, SHA-256 of the exact stored original body, expected active row count, and an explicit UTC expiry:

```json
{
  "organizationId": "workspace-id",
  "enquiryId": "enquiry-id",
  "messageId": "linked-message-id",
  "bodySha256": "replace-with-64-lowercase-hex-characters",
  "expectedRows": 10,
  "expiresAt": "2030-01-01T09:01:00.000Z"
}
```

Use a short expiry. This is not authorization to arm an environment, query other mail, deploy, or send anything. Normal workers and Retry do not read this setting. Keep outreach paused throughout. In Products, expand the re-read preview, verify the displayed enquiry and count, then explicitly confirm. A consumed audit receipt disarms this enquiry automatically; remove the private environment setting after use as well.

The operation is synchronous. It accepts only a retained body-only inbound RFQ with the same active machine row keys and no prior commercial use or active jobs. It keeps the original email, row IDs and inventory records, reruns deterministic evidence checks, and atomically records the terminal status and a single consumption receipt. Indexed note scope stays held for review. It does not add background jobs, alerts, drafts, supplier searches, or provider calls. Mismatched, stale, previously used, manually edited, duplicate, or unpaused scope fails closed without changing the enquiry.
