"use server";

import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorizeOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import {
  cancelAssistantPendingAction,
  confirmAssistantPendingAction,
  runAssistantTurn,
} from "@/lib/assistant/engine";

function assistantError(message: string, conversationId?: string): never {
  const query = conversationId
    ? `c=${encodeURIComponent(conversationId)}&error=${encodeURIComponent(message)}`
    : `error=${encodeURIComponent(message)}`;
  redirect(`/assistant?${query}`);
}

export async function sendAssistantMessageAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const instruction = String(formData.get("instruction") ?? "").trim();
  const requestedConversation = String(formData.get("conversationId") ?? "").trim();
  const readOnly = formData.get("readOnly") === "1";
  const scope = {
    path: String(formData.get("scopePath") ?? "").trim() || null,
    recordId: String(formData.get("scopeRecord") ?? "").trim() || null,
    tab: String(formData.get("scopeTab") ?? "").trim() || null,
  };
  if (!instruction) assistantError("Type an instruction first.", requestedConversation);
  if (instruction.length > 4000) {
    assistantError("Keep the instruction under 4,000 characters.", requestedConversation);
  }

  let conversationId = requestedConversation;
  if (conversationId) {
    const existing = await db.assistantConversation.findFirst({
      where: { id: conversationId, userId: user.id },
    });
    if (!existing) assistantError("That conversation was not found.");
  } else {
    const created = await db.assistantConversation.create({
      data: { userId: user.id, title: instruction.slice(0, 80) },
    });
    conversationId = created.id;
  }

  let error: string | undefined;
  try {
    const result = await runAssistantTurn({ conversationId, user, instruction, readOnly, scope });
    if (!result.ok) error = result.error ?? "The assistant could not run that instruction.";
    if (result.conversationId) conversationId = result.conversationId;
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : "The assistant failed unexpectedly.";
  }

  revalidateOrgPath(user.organizationId, "/assistant");
  const params = new URLSearchParams({ c: conversationId });
  if (error) params.set("error", error);
  if (readOnly) params.set("readOnly", "1");
  if (readOnly) params.set("embedded", "1");
  if (scope.path) params.set("scopePath", scope.path);
  if (scope.recordId) params.set("scopeRecord", scope.recordId);
  if (scope.tab) params.set("scopeTab", scope.tab);
  redirect(`/assistant?${params.toString()}`);
}

export async function confirmAssistantActionAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const id = String(formData.get("pendingActionId") ?? "").trim();
  if (!id) assistantError("No prepared action was selected.");

  const result = await confirmAssistantPendingAction({ id, user });
  revalidateOrgPath(user.organizationId, "/assistant");
  if (!result.conversationId) assistantError(result.error ?? "That prepared action was not found.");
  const params = new URLSearchParams({ c: result.conversationId });
  if (!result.ok) params.set("error", result.error ?? "The action could not be completed.");
  redirect(`/assistant?${params.toString()}`);
}

export async function cancelAssistantActionAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const id = String(formData.get("pendingActionId") ?? "").trim();
  if (!id) assistantError("No prepared action was selected.");

  const result = await cancelAssistantPendingAction({ id, user });
  revalidateOrgPath(user.organizationId, "/assistant");
  if (!result.conversationId) assistantError(result.error ?? "That prepared action was not found.");
  const params = new URLSearchParams({ c: result.conversationId });
  if (!result.ok) params.set("error", result.error ?? "The action could not be cancelled.");
  redirect(`/assistant?${params.toString()}`);
}

export async function newAssistantConversationAction() {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const conversation = await db.assistantConversation.create({
    data: { userId: user.id, title: "New conversation" },
  });
  revalidateOrgPath(user.organizationId, "/assistant");
  redirect(`/assistant?c=${conversation.id}`);
}
