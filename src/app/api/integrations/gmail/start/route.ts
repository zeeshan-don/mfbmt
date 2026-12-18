import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { requireOwner } from "@/lib/auth";
import {
  createGmailOAuthState,
  gmailAuthorizeUrl,
  gmailConfigured,
  gmailMailboxBinding,
  normalizeGmailMailboxEmail,
  type GmailOAuthIntent,
} from "@/lib/email/oauth";
import { getMailboxConnection, isSplitMailboxMode, normalizeMailboxRole } from "@/lib/email/mailboxes";
import { env } from "@/lib/env";
import { runWithTenant } from "@/lib/tenant";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function back(error: string, split = false) {
  return NextResponse.redirect(`${env.APP_URL}/settings?error=${encodeURIComponent(error)}${split ? "#email" : "#integrations"}`);
}

export async function GET(request: Request) {
  const user = await requireOwner();
  const url = new URL(request.url);
  const mailboxParam = url.searchParams.get("mailbox");
  const mailboxRole = normalizeMailboxRole(mailboxParam);
  if (mailboxParam !== null && !mailboxRole) {
    return back("Choose Sales or Procurement for this Gmail connection.", true);
  }
  if (!gmailConfigured()) {
    return back("Gmail sign-in is not available. Ask your administrator to configure the Google OAuth application.", Boolean(mailboxRole));
  }

  const intent: GmailOAuthIntent = url.searchParams.get("intent") === "send" ? "send" : "read";
  const tenant = { organizationId: user.organizationId, userId: user.id, source: "internal" } as const;
  if (!mailboxRole && await runWithTenant(tenant, () => isSplitMailboxMode())) {
    return back("This workspace uses separate mailboxes. Connect Gmail from the Sales or Procurement card.", true);
  }

  let expectedEmail: string | null = null;
  let expectedBinding: string | null = null;
  if (mailboxRole) {
    const previous = await runWithTenant(tenant, () => getMailboxConnection(mailboxRole));
    expectedBinding = gmailMailboxBinding(previous);
    const requested = url.searchParams.get("expected_email");
    const expected = normalizeGmailMailboxEmail(requested);
    if (requested !== null && !expected) return back("Enter a valid Gmail address for this role.", true);
    if (intent === "send" && (!previous || previous.provider !== "GMAIL" || previous.status === "DISCONNECTED")) {
      return back("Connect the intended Gmail account for this role before enabling sending.", true);
    }
    if (previous && previous.status !== "DISCONNECTED") {
      if (previous.provider !== "GMAIL") return back("Disconnect the current provider for this role before connecting Gmail.", true);
      const saved = normalizeGmailMailboxEmail(previous.address);
      if (!saved || (expected && expected !== saved)) {
        return back("Disconnect the Gmail role before changing its connected address.", true);
      }
      expectedEmail = saved;
    } else {
      expectedEmail = expected;
    }
    if (!expectedEmail) return back("Enter the expected Gmail address for this mailbox role.", true);
  }

  const { state, cookieValue, challenge } = createGmailOAuthState({
    organizationId: user.organizationId,
    userId: user.id,
    intent,
    mailboxRole,
    expectedEmail,
    expectedBinding,
  });
  const store = await cookies();
  store.set("oauth_state_gmail", cookieValue, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });

  return NextResponse.redirect(gmailAuthorizeUrl({
    state, codeChallenge: challenge, intent, mailboxRole,
    loginHint: expectedEmail ?? url.searchParams.get("login_hint"),
  }));
}
