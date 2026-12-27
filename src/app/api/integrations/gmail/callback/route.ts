import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { requireOwner } from "@/lib/auth";
import { exchangeGmailCode, verifyGmailOAuthState } from "@/lib/email/oauth";
import { env } from "@/lib/env";
import { writeAudit } from "@/lib/audit";
import { JOB_TYPES } from "@/lib/constants";
import { runWithTenant } from "@/lib/tenant";
import { enqueueJob } from "@/lib/workflow/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function back(error: string, split = false, onboarding = false) {
  return NextResponse.redirect(`${env.APP_URL}${onboarding?"/onboarding":"/settings"}?error=${encodeURIComponent(error)}${onboarding||split?"#email":"#integrations"}`);
}

export async function GET(request: Request) {
  const user = await requireOwner();
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const store = await cookies();
  const cookieValue = store.get("oauth_state_gmail")?.value;
  // Consume state once on successful or failed callbacks.
  store.delete("oauth_state_gmail");

  const verified = verifyGmailOAuthState({
    cookieValue,
    returnedState: url.searchParams.get("state"),
    organizationId: user.organizationId,
    userId: user.id,
  });
  if (!verified.ok) return back(verified.error);
  const { mailboxRole, verifier, intent, expectedEmail, expectedBinding, nonce } = verified.data;
  const split = Boolean(mailboxRole);
  const onboarding=verified.data.returnTo==="onboarding";
  if (url.searchParams.has("error")) return back("Gmail permission was not granted. Try connecting again.", split, onboarding);
  if (!code) return back("Google did not return an authorisation code. Please start again.", split, onboarding);

  const saved = await runWithTenant(
    { organizationId: user.organizationId, userId: user.id, source: "internal" },
    async () => {
      const result = await exchangeGmailCode({
        code, codeVerifier: verifier, intent, mailboxRole, expectedEmail, expectedBinding,
      }).catch(() => ({ ok: false as const, error: "Gmail could not finish connecting. Check the account and try again." }));
      if (!result.ok) return result;

      // The recurring worker can recover a failed initial enqueue without
      // rewriting the role connection or another mailbox.
      let initialSyncQueued = false;
      if (mailboxRole && intent !== "send") {
        initialSyncQueued = await enqueueJob({
          type: JOB_TYPES.SYNC_EMAIL,
          payload: { trigger: "initial" },
          idempotencyKey: `gmail-initial:${mailboxRole}:${nonce}`,
          maxAttempts: 5,
        }).then(() => true).catch(() => false);
      }
      await writeAudit({
        actorId: user.id,
        actorLabel: user.name,
        action: mailboxRole
          ? intent === "send" ? "integration.mailbox_sending_enabled" : "integration.mailbox_oauth_connected"
          : "integration.oauth_connected",
        entityType: mailboxRole ? "MailboxConnection" : "Integration",
        entityId: mailboxRole ? `${mailboxRole}:${result.accountEmail}` : "GMAIL",
        meta: { role: mailboxRole, mailbox: result.accountEmail, initialSyncQueued },
      });
      return result;
    },
  );
  if (!saved.ok) return back(saved.error, split, onboarding);
  return NextResponse.redirect(`${env.APP_URL}${onboarding?"/onboarding":"/settings"}?saved=1${onboarding||split?"#email":"#integrations"}`);
}
