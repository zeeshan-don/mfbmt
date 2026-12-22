import { db } from "../db";
import { getMailboxConfig, listMailboxConnections, readMailboxSecrets, MAILBOX_ROLES, type MailboxRow } from "../email/mailboxes";
import { getWhatsAppConnection } from "../integrations/whatsapp";
import { getCurrentOrganization } from "../organization";
import { workerLiveness } from "../workflow/jobs";

/** Summarize stored OAuth readiness without refreshing or sending from a mailbox. */
export async function readMailboxSetupState(row: MailboxRow) {
  const config = (await getMailboxConfig(row)) ?? {};
  const credentials = row.status === "CONNECTED" ? await readMailboxSecrets(row).catch(() => ({} as Record<string, string>)) : {};
  const address = row.address.trim().toLowerCase();
  const hasUsableCredentials = Boolean(
    credentials.REFRESH_TOKEN || (credentials.ACCESS_TOKEN && Number(credentials.EXPIRES_AT) > Date.now()),
  );
  const scopes = Array.isArray(config.grantedScopes) ? config.grantedScopes : [];
  const outlook = row.provider === "MICROSOFT365";
  const gmail = row.provider === "GMAIL";
  const gmailIdentityVerified = typeof config.googleSubject === "string" && Boolean(config.googleSubject.trim());
  const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
  const gmailSend = "https://www.googleapis.com/auth/gmail.send";
  const supported = outlook || row.provider === "GMAIL" || row.provider === "ZOHO_MAIL";
  const connected = row.status === "CONNECTED" && supported && hasUsableCredentials &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) && typeof config.accountEmail === "string" &&
    config.accountEmail.trim().toLowerCase() === address &&
    (!outlook || scopes.includes("Mail.Read")) && (!gmail || (gmailIdentityVerified && scopes.includes(gmailRead)));
  const sendingEnabled = connected && config.sendingEnabled === true &&
    (!outlook || scopes.includes("Mail.Send")) && (!gmail || scopes.includes(gmailSend));
  return { connected, sendingEnabled, address };
}

// The OAuth setup protects new connections against role aliases. Recheck the
// same invariant on stored rows (including older or imported connections)
// before representing setup as complete. Stable provider IDs stay server-side.
async function rolesShareProviderAccount(rows: MailboxRow[]): Promise<boolean> {
  const sales = rows.find(({ role }) => role === "SALES");
  const procurement = rows.find(({ role }) => role === "PROCUREMENT");
  if (!sales || !procurement || sales.provider !== procurement.provider) return false;
  if (sales.provider !== "GMAIL" && sales.provider !== "MICROSOFT365") return false;
  const [a, b] = await Promise.all([getMailboxConfig(sales), getMailboxConfig(procurement)]);
  const id = (value: unknown) => typeof value === "string" ? value.trim() : "";
  if (sales.provider === "GMAIL") return Boolean(id(a.googleSubject)) && id(a.googleSubject) === id(b.googleSubject);
  return Boolean(id(a.graphUserId)) && id(a.graphUserId) === id(b.graphUserId) &&
    (!id(a.tenantId) || !id(b.tenantId) || id(a.tenantId) === id(b.tenantId));
}

export async function getOnboardingReadiness() {
  const [org, whatsapp, gmail, microsoft, mailboxes, products, rules, worker] = await Promise.all([
    getCurrentOrganization(),
    getWhatsAppConnection(),
    db.integration.findFirst({ where: { key: "GMAIL" } }),
    db.integration.findFirst({ where: { key: "MICROSOFT365" } }),
    listMailboxConnections(),
    db.product.count(),
    db.pricingRule.count({ where: { isActive: true } }),
    workerLiveness(),
  ]);
  const split = mailboxes.length > 0;
  const mailbox = split ? undefined : [gmail, microsoft].find((integration) => integration?.status === "CONNECTED");
  const roles = split ? await Promise.all(MAILBOX_ROLES.map(async (role) => {
    const row = mailboxes.find((mailbox) => mailbox.role === role);
    return row ? { role, ...(await readMailboxSetupState(row)) } : { role, connected: false, sendingEnabled: false, address: "" };
  })) : [];
  const splitEmail = split ? {
    roles,
    distinctIdentities: new Set(roles.map(({ address }) => address).filter(Boolean)).size === MAILBOX_ROLES.length && !(await rolesShareProviderAccount(mailboxes)),
    intakeReady: roles.every(({ connected }) => connected),
    sendingReady: roles.every(({ sendingEnabled }) => sendingEnabled),
  } : null;
  const communicationReady = splitEmail
    ? splitEmail.distinctIdentities && splitEmail.intakeReady && splitEmail.sendingReady
    : Boolean(whatsapp?.connected || mailbox);
  const companyComplete = Boolean(org?.address && org?.email && (org?.taxRegistrationNumber || org?.legalName));
  const sourcingFirst = org?.inventoryMode === "SOURCING_FIRST";
  const inventoryConfigured = sourcingFirst || Boolean(org?.inventoryConfiguredAt) || products > 0;
  const workerHealthy = worker.status === "HEALTHY";
  const canComplete = Boolean(companyComplete && communicationReady && inventoryConfigured && rules > 0 && workerHealthy);

  return { org, whatsapp, mailbox, splitEmail, products, rules, worker, companyComplete, sourcingFirst, inventoryConfigured, workerHealthy, canComplete };
}
