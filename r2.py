p='src/lib/orders/customerCounteroffer.ts'
s=open(p).read()
start=s.index('  const requestedPrice = parseRequestedPrice(')
end=s.index('  const targetPrice = floorPrice != null', start)
old=s[start:end]
new='''  const requestedPrice = parseRequestedPrice(input.subject ?? null, input.body, Number(quotation.subtotal));
  if (requestedPrice == null) {
    const organizationId = await requireTenantId();
    const review = await db.customerAcceptanceReview.create({
      data: {
        quotationId: quotation.id,
        quotationVersion: quotation.version,
        customerId: null,
        source: "EMAIL",
        provider: input.provider,
        externalMessageId: input.externalMessageId,
        fromAddress: from,
        subject: input.subject and (input.subject[:300]) or None,
        bodySummary: input.body[:6000],
        extractionJson: '{"status": "CLARIFICATION_PENDING", "requestedPrice": null, "targetPrice": null}',
        comparisonJson: '{"status": "PENDING"}',
        receivedAt: input.receivedAt or __import__("datetime").datetime.utcnow(),
      },
      select: {"id": True},
    });
    await enqueueJob({
      type: JOB_TYPES.PROCESS_COUNTEROFFER,
      payload: {"reviewId": review["id"], "externalMessageId": input.externalMessageId},
      idempotencyKey: "process-counteroffer:" + organizationId + ":" + input.externalMessageId,
      maxAttempts: 5,
    })
    return {"handled": True, "duplicate": False, "quotationId": quotation.id}
  }

'''
# That Python dict syntax is wrong for TS. Instead use raw TS string.
