import { Card, CardHeader, Button, Notice } from "@/components/ui";
import { OnboardingSubmitForm } from "@/components/onboarding-submit-form";
import { buyerClarificationPreview } from "@/lib/procurement/buyerClarificationPermission";
import { saveBuyerClarificationPermissionAction, saveOnboardingBuyerClarificationAction } from "@/app/actions/buyerClarificationPermission";

type Props = { owner: { id: string; organizationId: string; role: string }; onboarding?: boolean };
export async function BuyerClarificationConsent({ owner, onboarding = false }: Props) {
  const preview = await buyerClarificationPreview(owner);
  const submit = onboarding ? saveOnboardingBuyerClarificationAction : undefined;
  return <section id="buyer-clarification">
    <Card>
      <CardHeader title="Optional: ask customers for missing details" description="Separate from permission to contact suppliers. Disabled unless you explicitly authorize it." />
      <div className="space-y-3 px-4 py-3 text-xs text-soft">
        {preview?.active ? <Notice tone="ok">Buyer clarification is authorized from {preview.sender}. You may revoke permission at any time.</Notice> : <Notice tone="warn">Automatic buyer clarification is off. Argus will not email a customer to resolve missing specifications without this permission.</Notice>}
        <p>Allow Argus to send at most one grouped, nonbinding question per enquiry from your verified Sales inbox to the authenticated original customer, only when essential details are missing. It may wait up to 72 hours for a reply. This does not authorize marketing, follow-up reminders, quotations, purchase commitments or supplier contact. Both commercial approvals still apply.</p>
        {!preview?.active && preview?.canAuthorize && preview.stamp ? (onboarding ?
          <OnboardingSubmitForm action={saveBuyerClarificationPermissionAction} submitAction={saveOnboardingBuyerClarificationAction} className="space-y-2">
            <input type="hidden" name="returnTo" value="onboarding" />
            <input type="hidden" name="mode" value="enable" /><input type="hidden" name="scope" value={preview.stamp} />
            <label className="flex items-start gap-2"><input type="checkbox" name="confirm" value="yes" required />I authorize this limited automatic buyer communication from {preview.sender} until I revoke it.</label>
            <Button variant="secondary" size="sm">Authorize buyer clarification</Button>
          </OnboardingSubmitForm> :
          <form action={saveBuyerClarificationPermissionAction} className="space-y-2">
            <input type="hidden" name="mode" value="enable" /><input type="hidden" name="scope" value={preview.stamp} />
            <label className="flex items-start gap-2"><input type="checkbox" name="confirm" value="yes" required />I authorize this limited automatic buyer communication from {preview.sender} until I revoke it.</label>
            <Button variant="secondary" size="sm">Authorize buyer clarification</Button>
          </form>
        ) : !preview?.active && <p>Finish verified business-reading and Sales mailbox sending setup, and review any automation pause, before granting this permission.</p>}
        {preview?.canRevoke ? (submit ?
          <OnboardingSubmitForm action={saveBuyerClarificationPermissionAction} submitAction={submit}>
            <input type="hidden" name="returnTo" value="onboarding" /><input type="hidden" name="mode" value="revoke" />
            <Button variant="secondary" size="sm">Revoke buyer clarification</Button>
          </OnboardingSubmitForm> :
          <form action={saveBuyerClarificationPermissionAction}>
            <input type="hidden" name="mode" value="revoke" />
            <Button variant="secondary" size="sm">Revoke buyer clarification</Button>
          </form>
        ) : null}
      </div>
    </Card>
  </section>;
}
