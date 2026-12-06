import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { randomBytes } from "node:crypto";
import { requireOwner } from "@/lib/auth";
import { zohoAuthorizeUrl, zohoConfigured } from "@/lib/email/zoho";
import { env } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  await requireOwner();

  if (!zohoConfigured()) {
    return NextResponse.redirect(
      `${env.APP_URL}/settings?error=${encodeURIComponent("Zoho OAuth is not configured. Set ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET.")}`,
    );
  }

  const state = `zoho.${randomBytes(16).toString("base64url")}`;
  const store = await cookies();
  store.set("oauth_state_zoho", state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });

  const authUrl = zohoAuthorizeUrl({ state });
  return NextResponse.redirect(authUrl);
}
