import { describe, it, expect } from "vitest";
import { toFollowUpSignal } from "./followUpEvents";

describe("toFollowUpSignal: the only thing allowed on the organization channel", () => {
  it("carries identifiers and nothing else, whatever the record holds", () => {
    const full: any = {
      _id: 7, leadId: 11, salesManagerName: "Asha", createdBy: "Asha", message: "call 9876543210, loan 50 lakh",
      siteVisitDate: null, createdAt: "x", followUpType: "call", createdByRole: "sales manager", sentToRole: "x",
      sentToUserId: 3, parentFollowUpId: 1, readAt: null, recording_r2_key: "recs/k.mp3", phone_number: "9876543210",
    };
    const s = toFollowUpSignal(full);
    expect(s).toEqual({ followUpId: "7", leadId: "11" });
    expect(JSON.stringify(s)).not.toMatch(/9876543210|recs\/|loan|Asha/);
  });
  it("keeps the sender's client message id for optimistic reconciliation", () => {
    expect(toFollowUpSignal({ _id: "1", leadId: "2", clientMessageId: "cm" })).toEqual({ followUpId: "1", leadId: "2", clientMessageId: "cm" });
  });
});
