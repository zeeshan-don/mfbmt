import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { requireOwner } from "@/lib/auth";
import {
  createMicrosoftOAuthState,
  microsoftAuthorizeUrl,
  microsoftConfigured,
  type MicrosoftOAuthIntent,
} from "@/lib/email/oauth";
import { env } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One-click Outlook connection.
 *
 * `intent=send` is the optional, separate consent for outbound email. Anything
 * else starts the read-only connection (Mail.Read only).
 */
export async function GET(request: Request) {
  const user = await requireOwner();
  const url = new URL(request.url);
  const returnTo=url.searchParams.get("returnTo")==="onboarding"?"onboarding" as const:undefined;

  if (!microsoftConfigured()) {
    return NextResponse.redirect(
      `${env.APP_URL}${returnTo?"/onboarding":"/settings"}?error=${encodeURIComponent(
        "Outlook sign-in is not available yet. The platform administrator must configure the Microsoft application.",
      )}${returnTo?"#email":"#integrations"}`,
    );
  }

  const intent: MicrosoftOAuthIntent = url.searchParams.get("intent") === "send" ? "send" : "read";
  const mailboxParam = url.searchParams.get("mailbox");
  const normalizedRole = mailboxParam?.trim().toUpperCase();
  const mailboxRole = normalizedRole === "SALES" || normalizedRole === "PROCUREMENT" ? normalizedRole : null;
  if (mailboxParam !== null && !mailboxRole) {
    return NextResponse.redirect(
      `${env.APP_URL}${returnTo?"/onboarding":"/settings"}?error=${encodeURIComponent("Choose Sales or Procurement for this Outlook connection.")}${returnTo?"#email":"#integrations"}`,
    );
  }
  const { state, cookieValue, challenge } = createMicrosoftOAuthState({
    organizationId: user.organizationId,
    userId: user.id,
    intent,
    mailboxRole,
    ...(returnTo ? {returnTo} : {}),
  });

  const store = await cookies();
  store.set("oauth_state_microsoft", cookieValue, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });

  return NextResponse.redirect(
    microsoftAuthorizeUrl({
      state,
      codeChallenge: challenge,
      intent,
      loginHint: url.searchParams.get("login_hint"),
    }),
  );
}
