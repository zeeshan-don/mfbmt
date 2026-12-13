"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  createForwardingCredentialAction,
  rotateForwardingCredentialAction,
  disableForwardingCredentialAction,
} from "@/app/actions/settings";
import { Button } from "@/components/ui";

export function ForwardingCredentialManager({ status }: { status: string }) {
  const router = useRouter();
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<{ ok: boolean; secret?: string; error?: string }>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error ?? "Could not update the forwarding credential.");
        return;
      }
      if (result.secret) setSecret(result.secret);
      else setSecret(null);
      router.refresh();
    });
  }

  return (
    <div className="space-y-3">
      {secret ? (
        <div className="rounded-control border border-warn bg-elevated px-3 py-2 text-xs text-ink">
          <p className="font-semibold">New forwarding credential (copy it now)</p>
          <code className="mt-1 block break-all">{secret}</code>
          <p className="mt-1 text-[11px] text-muted">
            This value is shown only once. It is not stored in the address bar or logs. Reload this page to clear it.
          </p>
        </div>
      ) : null}
      {error ? <p className="text-[11px] text-warn">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
        <Button size="sm" disabled={pending} onClick={() => run(createForwardingCredentialAction)}>
          Create credential
        </Button>
        <Button size="sm" disabled={pending} onClick={() => run(rotateForwardingCredentialAction)}>
          Rotate credential
        </Button>
        <Button size="sm" variant="danger" disabled={pending} onClick={() => run(disableForwardingCredentialAction)}>
          Disable
        </Button>
      </div>
    </div>
  );
}
