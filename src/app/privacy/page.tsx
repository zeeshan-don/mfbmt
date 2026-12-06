import { getCurrentUser } from "@/lib/auth";
import { redirect } from "next/navigation";

export const metadata = {
  title: "Privacy Policy",
};

export default async function PrivacyPage() {
  // Public page; allow viewing while signed in too.
  return (
    <main className="mx-auto max-w-3xl px-4 py-12 text-ink">
      <h1 className="text-2xl font-semibold tracking-tight">Privacy Policy</h1>
      <p className="mt-2 text-sm text-muted">Last updated: December 6, 2026</p>

      <section className="mt-6 space-y-3 text-sm leading-6 text-soft">
        <p>
          This Privacy Policy describes how MFBMT (&quot;we&quot;, &quot;us&quot;, &quot;our&quot;) collects, uses and
          protects information when you use the Orchestrator Procurement Intelligence application
          (the &quot;Service&quot;).
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Information we collect</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Account information: name, email address, password (stored hashed), role and permissions.</li>
          <li>Workspace data you create: organisations, enquiries, customers, suppliers, products, inventory, quotations, orders, approvals and audit logs.</li>
          <li>Communications: emails and WhatsApp messages sent or received through the Service, including attachments.</li>
          <li>Technical data: IP address, user agent, session tokens, and timestamps for security and audit purposes.</li>
        </ul>

        <h2 className="mt-4 text-base font-semibold text-ink">How we use information</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>To provide and operate the Service, including authentication, tenant isolation and audit logging.</li>
          <li>To send quotations, supplier RFQs and notifications on your behalf through connected email and WhatsApp accounts.</li>
          <li>To improve reliability and security, and to investigate incidents.</li>
        </ul>

        <h2 className="mt-4 text-base font-semibold text-ink">Data sharing</h2>
        <p>
          We do not sell personal data. Data is shared only with service providers necessary to run the
          Service (hosting, database, email/WhatsApp delivery) and only under their own privacy terms.
          We may disclose data if required by law.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Data retention</h2>
        <p>
          Data is retained for as long as your workspace is active and as required for audit, accounting
          and legal obligations. You may request deletion of your workspace data by contacting the
          workspace owner or administrator.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Security</h2>
        <p>
          We use hashed passwords, httpOnly session cookies, role-based access control, tenant isolation
          and audit logging. No method of transmission or storage is 100% secure.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Your rights</h2>
        <p>
          Depending on your jurisdiction, you may have rights to access, correct or delete your personal
          data. Contact your workspace owner or administrator to exercise these rights.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Contact</h2>
        <p>
          Questions about this policy should be directed to your workspace owner or administrator.
        </p>
      </section>

      <p className="mt-8 text-xs text-muted">
        <a href="/login" className="text-accent hover:underline">Back to sign in</a>
      </p>
    </main>
  );
}
