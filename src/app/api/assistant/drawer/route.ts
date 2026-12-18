import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { answerDrawerQuestion } from "@/lib/assistant/drawer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: "Sign in required." }, { status: 401 });
  }
  if (user.role !== "OWNER") {
    return NextResponse.json({ ok: false, error: "Ask Argus is available to the workspace owner only." }, { status: 403 });
  }
  let body: {
    conversationId?: string | null;
    instruction?: string;
    scope?: { path?: string | null; recordId?: string | null; tab?: string | null; filter?: string | null };
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request body." }, { status: 400 });
  }
  const result = await answerDrawerQuestion({
    user,
    conversationId: body.conversationId ?? null,
    instruction: String(body.instruction ?? ""),
    scope: body.scope ?? {},
  });
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json(result);
}
