import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { listProgressEvents } from "@/lib/workflow/progress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Server-Sent Events stream of durable processing progress.
 *
 * Why SSE rather than a new realtime dependency: progress is one-way, the
 * deployment may not have Pusher configured, and the events already live in
 * PostgreSQL. The stream only reads rows after the client's cursor, so a
 * reconnect replays exactly what was missed and duplicate delivery is impossible.
 *
 * Query: `?enquiryId=…&after=…` (after may also arrive as Last-Event-ID).
 * Tenant isolation comes from the session, never from the query string.
 */
export async function GET(request: Request) {
  const user = await authorize();
  if (!user) return new Response("Unauthorized", { status: 401 });
  if (!user.permissions.includes("enquiries.view")) {
    return new Response("Forbidden", { status: 403 });
  }

  const url = new URL(request.url);
  const enquiryId = url.searchParams.get("enquiryId");
  const lastEventId = request.headers.get("last-event-id");
  let cursor = url.searchParams.get("after") ?? lastEventId ?? null;

  if (enquiryId) {
    const owned = await db.enquiry.findFirst({
      where: { id: enquiryId, organizationId: user.organizationId },
      select: { id: true },
    });
    if (!owned) return new Response("Not found", { status: 404 });
  }

  const organizationId = user.organizationId;
  const encoder = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      const writeEvents = async () => {
        const events = await listProgressEvents({ organizationId, enquiryId, after: cursor, limit: 100 });
        for (const event of events) {
          send(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
          cursor = event.id;
        }
      };

      let cleanup = () => {};

      const finish = (reason: string) => {
        if (closed) return;
        cleanup();
        send(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };

      send("retry: 3000\n\n");
      try {
        await writeEvents();
      } catch {
        finish("error");
        return;
      }

      // Bounded poll on an indexed cursor: cheap for the database, and the
      // client never has to re-request the page to see progress.
      const poll = setInterval(() => {
        void writeEvents().catch(() => finish("error"));
      }, 2_000);
      const heartbeat = setInterval(() => send(": keep-alive\n\n"), 15_000);
      const stop = setTimeout(() => finish("timeout"), 10 * 60_000);

      cleanup = () => {
        clearInterval(poll);
        clearInterval(heartbeat);
        clearTimeout(stop);
      };
      request.signal.addEventListener("abort", () => {
        cleanup();
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      });
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
