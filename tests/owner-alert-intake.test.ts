import { describe, expect, it } from "vitest";
import { classifyMessage } from "../src/lib/ai/classify";
import { isStandaloneOwnerAlert, OWNER_ALERT_FOOTER } from "../src/lib/email/ownerAlertFormat";

const app = "http://localhost:3000";
const input = {
  subject: "[Procurement] Supplier quotation available",
  text: ["Hello Workspace owner,", "A quote arrived requesting 100 zinc plated bolts.",
    "Open: http://localhost:3000/suppliers/replies", OWNER_ALERT_FOOTER].join("\n"),
  channel: "EMAIL",
  hasAttachments: false,
  allowAi: false,
};

describe("standalone Argus notifications are not customer enquiries", () => {
  it("keeps the real alert template out of RFQ intake even with quote language", async () => {
    expect(isStandaloneOwnerAlert(input, app)).toBe(true);
    const result = await classifyMessage(input);
    expect(result).toMatchObject({source:"rule", needsReview:false, result:{classification:"BUSINESS_OTHER", isQuotationRequest:false}});
  });
  it.each([
    { ...input, subject: "Re: " + input.subject, text: "Could you quote 100 M12 bolts?\n\n> " + input.text },
    { ...input, text: "Please quote 26 gate valves.\n\n" + input.text },
    { ...input, text: input.text.replace(app, "https://mail.example.test") },
    { ...input, hasAttachments: true },
    { ...input, channel: "WHATSAPP" },
    { ...input, subject: "Request for quotation" },
  ])("does not suppress quoted context, other senders, or attached demand", (candidate) => {
    expect(isStandaloneOwnerAlert(candidate,app)).toBe(false);
  });
});
