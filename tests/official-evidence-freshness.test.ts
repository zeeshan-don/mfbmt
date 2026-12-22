import { describe, expect, it } from "vitest";
import { exactOfficialObservation, isCurrentWebEvidenceTime, officialObservationEvidenceId, VERIFIED_WEB_EVIDENCE_MAX_AGE_MS } from "../src/lib/unattended/officialEvidenceFreshness";

const product = "https://fixture.example/valve";
const contacts = "https://fixture.example/contact";
const sales = "sales@fixture.example";
const salesNext = "quotes@fixture.example";
const now = new Date("2026-12-20T09:00:00Z");
const time = (delta: number) => new Date(now.getTime() + delta).toISOString();
const age = VERIFIED_WEB_EVIDENCE_MAX_AGE_MS;
const proof = (input: { productTime?: string | null; contactTime?: string | null; verifiedEmail?: string; observedEmail?: string } = {}) => ({
  sourceUrl: product, capabilityText: "Gate valve DN25 SS316 API 600", email: input.verifiedEmail ?? sales,
  observedProductAt: input.productTime === undefined ? time(0) : input.productTime,
  contact: { officialContactUrl: contacts, hasPublicEmail: true, contactCheckStatus: "CHECKED",
    verificationStatus: "VERIFIED_PUBLIC_EMAIL", verifiedEmail: input.verifiedEmail ?? sales,
    pages: [{ sourceUrl: contacts, status: "PUBLIC_PAGE", emails: [input.observedEmail ?? sales],
      retrievedAt: input.contactTime === undefined ? time(0) : input.contactTime }] },
});
const id = (observation: NonNullable<ReturnType<typeof exactOfficialObservation>>) => officialObservationEvidenceId({
  enquiryId: "fixture-enquiry", enquiryItemId: "item", supplierId: "supplier", observation,
});

describe("stamped exact official web evidence", () => {
  it("uses the older checked page time and does not renew cached parsing or duplication", () => {
    const observed = proof({ productTime: time(-7 * 60 * 60_000) });
    const first = exactOfficialObservation(observed, now)!;
    const cached = exactOfficialObservation(observed, new Date(now.getTime() + 60_000))!;
    expect(first.checkedAt.toISOString()).toBe(observed.observedProductAt);
    expect(cached.checkedAt).toEqual(first.checkedAt);
    expect(id(cached)).toBe(id(first));
    expect(exactOfficialObservation(observed, new Date(first.checkedAt.getTime() + age))).toBeNull();
  });

  it("creates a new append-only version only after fresh exact observations", () => {
    const historical = exactOfficialObservation(proof({ productTime: time(-age), contactTime: time(-age) }),
      new Date(now.getTime() - age))!;
    const refreshed = exactOfficialObservation(proof(), now)!;
    expect(id(historical)).not.toBe(id(refreshed));
    expect(isCurrentWebEvidenceTime(historical.checkedAt, now)).toBe(false);
    expect(isCurrentWebEvidenceTime(refreshed.checkedAt, now)).toBe(true);
    expect(exactOfficialObservation(proof({ productTime: time(-age), contactTime: time(0) }), now)).toBeNull();
    expect(exactOfficialObservation(proof({ productTime: time(0), contactTime: time(-age) }), now)).toBeNull();
  });

  it("binds a changed address only when that exact official page actually showed it", () => {
    expect(exactOfficialObservation(proof({ verifiedEmail: salesNext, observedEmail: sales }), now)).toBeNull();
    const previous = exactOfficialObservation(proof(), now)!;
    const replaced = exactOfficialObservation(proof({ verifiedEmail: salesNext, observedEmail: salesNext }), now)!;
    expect(id(replaced)).not.toBe(id(previous));
    expect(replaced.email).toBe(salesNext);
  });

  it("rejects missing legacy provenance, future timestamps, and the wrong observed contact page", () => {
    expect(exactOfficialObservation(proof({ productTime: null }), now)).toBeNull();
    expect(exactOfficialObservation(proof({ contactTime: null }), now)).toBeNull();
    expect(exactOfficialObservation(proof({ contactTime: time(1) }), now)).toBeNull();
    const adjacent = proof();
    adjacent.contact.pages[0].sourceUrl = "https://fixture.example/adjacent-contact";
    expect(exactOfficialObservation(adjacent, now)).toBeNull();
  });
});
