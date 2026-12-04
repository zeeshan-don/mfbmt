"use server";

import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { revalidateOrgPath } from "@/lib/revalidate";
import { getOwnerWorkQueue } from "@/lib/workflow/ownerWorkQueue";

export async function dismissWorkItemAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const itemKey = String(formData.get("itemKey") ?? "").trim();
  if (!itemKey) redirect("/");

  await db.dismissedWorkItem.upsert({
    where: { userId_itemKey: { userId: user.id, itemKey } },
    create: {
      organizationId: user.organizationId,
      userId: user.id,
      itemKey,
    },
    update: { dismissedAt: new Date() },
  });

  revalidateOrgPath(user.organizationId, "/");
}

export async function dismissAllWorkItemsAction() {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const queue = await getOwnerWorkQueue({ limit: 1000, timeZone: user.organizationTimezone, userId: user.id });
  const keys = queue.items.map((item) => item.id);
  if (keys.length === 0) {
    revalidateOrgPath(user.organizationId, "/");
    return;
  }

  await db.dismissedWorkItem.createMany({
    data: keys.map((itemKey) => ({
      organizationId: user.organizationId,
      userId: user.id,
      itemKey,
    })),
    skipDuplicates: true,
  });

  revalidateOrgPath(user.organizationId, "/");
}
