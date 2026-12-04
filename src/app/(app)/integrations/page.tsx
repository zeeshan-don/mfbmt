import Link from "next/link";
import { requirePlatformAdmin } from "@/lib/auth";
import { INTEGRATION_HEALTH_LABELS, getIntegrationHealth } from "@/lib/integrations/health";
import { storageReadiness } from "@/lib/storage";
import { formatDateTime } from "@/lib/format";
import { Badge, Button, Card, CardHeader, Notice, PageHeader } from "@/components/ui";
import { runDiagnosticAction } from "@/app/actions/diagnostics";

export const dynamic = "force-dynamic";

/**
 * Organization-scoped integration diagnostics. Rendering this page makes no
 * provider request; each check is an explicit owner action. No secret value is
 * displayed or returned by the underlying diagnostics.
 */
export default async function IntegrationsPage({
  searchParams,
}: {
  searchParams: Promise<{ checked?: string; result?: string; error?: string }>;
}) {
  const user = await requirePlatformAdmin();
  const tz = user.organizationTimezone;
  const flags = await searchParams;
  const diagnostics = await getIntegrationHealth();
  const storage = storageReadiness();

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Provider health"
        title="Integrations"
        description="Status is based on real provider checks for this workspace. Stored credentials alone never count as connected."
        actions={
          <Link href="/settings#integrations" className="text-xs text-accent hover:underline">
            Manage connections in Settings
          </Link>
        }
      />

      {flags.error ? <Notice tone="danger" title="Could not run the check">{flags.error}</Notice> : null}
      {flags.checked ? (
        <Notice tone="info" title={`Last check: ${flags.checked}`}>
          {flags.result ?? "Check finished."}
        </Notice>
      ) : null}

      {!storage.ok ? (
        <Notice tone="warn" title="File storage is not ready">
          {storage.detail} File uploads and supplier attachment processing fail closed until this is corrected.
        </Notice>
      ) : null}

      <Card>
        <CardHeader
          title="Provider status"
          description="Live checks are non-destructive: profile/metadata reads and a minimal AI prompt. No customer or supplier message is sent."
        />
        <ul className="divide-y divide-line">
          {diagnostics.map((integration) => (
            <li key={integration.key} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium text-ink">{integration.label}</p>
                  <Badge tone={integration.tone}>{INTEGRATION_HEALTH_LABELS[integration.state]}</Badge>
                  {integration.authenticated === true ? <Badge tone="ok">Authenticated</Badge> : null}
                  {integration.authenticated === false ? <Badge tone="warn">Not authenticated</Badge> : null}
                </div>
                <p className="mt-1 text-xs text-soft">{integration.detail}</p>
                {integration.remediation ? <p className="mt-1 text-[11px] text-muted">{integration.remediation}</p> : null}
                <p className="mt-1 text-[11px] text-muted">
                  Checked {integration.lastCheckedAt ? formatDateTime(integration.lastCheckedAt, tz) : "never"}
                  {integration.lastSuccessAt ? ` · last success ${formatDateTime(integration.lastSuccessAt, tz)}` : ""}
                  {integration.lastSyncAt ? ` · last sync ${formatDateTime(integration.lastSyncAt, tz)}` : ""}
                </p>
              </div>
              <form action={runDiagnosticAction}>
                <input type="hidden" name="key" value={integration.key} />
                <Button size="sm" variant={integration.configured ? "primary" : "ghost"}>
                  Run check
                </Button>
              </form>
            </li>
          ))}
        </ul>
      </Card>

      <p className="text-[11px] text-muted">
        Diagnostics never display tokens, API keys or account secrets. WhatsApp and email are read-only checks; sending a
        supplier RFQ, follow-up or purchase order still requires explicit owner approval.
      </p>
    </div>
  );
}
