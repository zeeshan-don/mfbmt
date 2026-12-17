p='src/lib/orders/customerCounteroffer.ts'
s=open(p).read()
s=s.replace('import { correlateCustomerReply } from "./customerAcceptance";',
            'import { correlateCustomerReply } from "./customerAcceptance";\nimport { enqueueJob } from "../workflow/jobs";\nimport { JOB_TYPES } from "../constants";')
old='''  if (existingReview && (reviewState.status === "CLARIFICATION_SENT" || reviewState.status === "REVISION_SENT")) {
    return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
  }'''
new='''  if (existingReview && (reviewState.status === "CLARIFICATION_SENT" || reviewState.status === "REVISION_SENT")) {
    return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
  }
  if (existingReview) {
    const organizationId = await requireTenantId();
    await enqueueJob({
      type: JOB_TYPES.PROCESS_COUNTEROFFER,
      payload: { reviewId: existingReview.id, externalMessageId: input.externalMessageId },
      idempotencyKey: "process-counteroffer:" + organizationId + ":" + input.externalMessageId,
      maxAttempts: 5,
    }).catch(() => undefined);
    return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
  }'''
assert old in s
s=s.replace(old,new)
open(p,'w').write(s)
print("done")
