"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { login } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";

export async function loginAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const workspace = String(formData.get("workspace") ?? "").trim();
  const invited = formData.get("invited") === "1";
  function retry(error: string): never {
    const params = new URLSearchParams({ error });
    if (workspace) params.set("workspace", workspace);
    if (invited) params.set("invited", "1");
    redirect("/login?" + params);
  }
  if (!email || !password) retry("Enter your email and password.");

  const headerList = await headers();
  const result = await login(email, password, {
    ip: headerList.get("x-forwarded-for")?.split(",")[0]?.trim(),
    userAgent: headerList.get("user-agent") ?? undefined,
    workspace: workspace || undefined,
  });

  if (!result.ok) return retry(result.error);

  if (result.mfaRequired) {
    redirect(`/login/mfa?token=${encodeURIComponent(result.challengeToken)}`);
  }

  await writeAudit({
    organizationId: result.user.organizationId,
    actorId: result.user.id,
    actorLabel: result.user.name,
    action: "auth.login",
    entityType: "User",
    entityId: result.user.id,
  });

  if (result.user.mustChangePassword) redirect("/account?first=1");
  if (invited && result.user.role === "OWNER" && !result.user.organization.onboardingCompletedAt) redirect("/onboarding");
  redirect("/");
}
