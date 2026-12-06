export const metadata = {
  title: "Terms of Service",
};

export default function TermsPage() {
  return (
    <main className="mx-auto max-w-3xl px-4 py-12 text-ink">
      <h1 className="text-2xl font-semibold tracking-tight">Terms of Service</h1>
      <p className="mt-2 text-sm text-muted">Last updated: December 6, 2026</p>

      <section className="mt-6 space-y-3 text-sm leading-6 text-soft">
        <p>
          These Terms of Service (&quot;Terms&quot;) govern your use of the Orchestrator Procurement
          Intelligence application (the &quot;Service&quot;) provided by MFBMT (&quot;we&quot;, &quot;us&quot;).
          By accessing or using the Service, you agree to these Terms.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Use of the Service</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>You must be an authorised user of a workspace and comply with its owner&apos;s policies.</li>
          <li>You are responsible for the accuracy of data you enter and for actions taken under your account.</li>
          <li>You must not misuse the Service, attempt to access other tenants&apos; data, or interfere with its operation.</li>
        </ul>

        <h2 className="mt-4 text-base font-semibold text-ink">Accounts and security</h2>
        <p>
          You are responsible for keeping your credentials secure and for activity under your account.
          Notify the workspace owner immediately if you suspect unauthorised access.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Connected services</h2>
        <p>
          The Service can connect to third-party services (email, WhatsApp, search providers) on your
          behalf. Your use of those services is also governed by their own terms. You authorise us to
          act on your behalf within the scopes you grant.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Content and data</h2>
        <p>
          You retain ownership of the data you submit. You grant us a limited licence to host, process
          and transmit that data solely to provide the Service.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Availability and changes</h2>
        <p>
          The Service is provided &quot;as is&quot;. We may modify or discontinue features at any time. We
          are not liable for indirect or consequential damages arising from use of the Service.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Termination</h2>
        <p>
          A workspace owner may terminate access at any time. We may suspend access for violations of
          these Terms or applicable law.
        </p>

        <h2 className="mt-4 text-base font-semibold text-ink">Contact</h2>
        <p>
          Questions about these Terms should be directed to your workspace owner or administrator.
        </p>
      </section>

      <p className="mt-8 text-xs text-muted">
        <a href="/login" className="text-accent hover:underline">Back to sign in</a>
        {" · "}
        <a href="/privacy" className="text-accent hover:underline">Privacy Policy</a>
      </p>
    </main>
  );
}
