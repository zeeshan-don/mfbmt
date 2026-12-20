# Buyer clarification drafts: exact BOQ rows only

When Argus can independently read a current email table but the buyer has not
identified a product or specified a material order basis, the Products tab can
prepare **one consolidated preview**. The open questions belong to the buyer,
not an owner guessing on their behalf. Neither displaying the preview nor
running sourcing creates an email draft in a mailbox, queues buyer contact,
or sends anything.

- An unidentified Unifix variant gets a request for product identity or an
  exact manufacturer and catalogue part number. Its dimensions are copied
  only as the row reference, not mapped to an inferred product.
- Shellac Bottle gets a question about contents versus container and the
  relevant volume or size, not an assumed pack size or material.
- An ambiguous jute-sack weight stays in kg as written. Argus asks whether
  it is the order weight or sack capacity, and only asks for a sack count
  if the buyer meant capacity per sack.

Optional commercial quote terms are not buyer blockers. Explicit source
details and documented comparable products are not replaced with these
questions. The preview requires exact current source cells and a complete
body schedule, with no extraction disagreement, missing attachment, or
expired bid. It uses the workspace’s established CUSTOMER record only if
the current From and the enquiry email are both the very same address.
An unknown, different, or unverified sender gets only an internal list,
never an addressed email. Excluded contacts do not produce a preview.

Each question is row-scoped. Held rows stay excluded from supplier
outreach, even if an old qualified result still exists; eligible siblings
can independently go through stock checks, supplier search and RFQ review.
This is not an exception to sender, compatibility, mail or pause policies.
No automatic buyer send or reply processing is enabled by this change.