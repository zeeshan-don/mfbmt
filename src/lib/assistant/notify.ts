import { db } from "../db";
import { writeAudit } from "../audit";
import { stringifyJson } from "../json";

/**
 * Finishes a watched background job in the owner's assistant conversation.
 *
 * The worker calls this inside the job's tenant context. It writes a durable
 * assistant message, marks the watch notified and creates an in-app
 * notification. It never sends an external message and never retries the job.
 */
export async function notifyAssistantJobWatchers(input: {
  jobId: string;
  status: "COMPLETED" | "FAILED";
  message: string;
}): Promise<number> {
  const watches = await db.assistantJobWatch.findMany({
    where: { jobId: input.jobId, status: "WATCHING" },
    select: { id: true, conversationId: true, userId: true },
  });
  let notified = 0;
  for (const watch of watches) {
    const summary =
      input.status === "COMPLETED"
        ? `Background job completed: ${input.message}`
        : `Background job failed: ${input.message}`;
    const step = {
      tool: "jobs.watch",
      title: "Background job update",
      category: "READ",
      status: input.status === "COMPLETED" ? "EXECUTED" : "FAILED",
      summary,
      link: `/assistant?c=${watch.conversationId}`,
      at: new Date().toISOString(),
    };
    await db.assistantMessage.create({
      data: {
        conversationId: watch.conversationId,
        role: "ASSISTANT",
        content: summary,
        stepsJson: stringifyJson([step]),
      },
    });
    await db.assistantConversation.update({
      where: { id: watch.conversationId },
      data: { lastMessageAt: new Date() },
    });
    await db.notification.create({
      data: {
        userId: watch.userId,
        type: "ASSISTANT_JOB",
        title: input.status === "COMPLETED" ? "A background task finished" : "A background task failed",
        body: summary,
        link: `/assistant?c=${watch.conversationId}`,
      },
    });
    await db.assistantJobWatch.update({
      where: { id: watch.id },
      data: { status: "NOTIFIED", notifiedAt: new Date() },
    });
    await writeAudit({
      actorLabel: "assistant",
      action: "assistant.job_notified",
      entityType: "AssistantJobWatch",
      entityId: watch.id,
      meta: { jobId: input.jobId, status: input.status },
    });
    notified += 1;
  }
  return notified;
}
