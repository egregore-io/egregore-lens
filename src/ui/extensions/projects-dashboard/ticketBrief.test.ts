import { describe, expect, it } from "vitest";
import { ticketBrief } from "./ProjectNeedActions";

describe("ticketBrief (Operator's tickets)", () => {
  it("reads Now and the numbered Left list", () => {
    expect(ticketBrief("Now: READY (prism 4a01b62).\nLeft:\n1. Owner runs it.\n2. triage verifies.\n\nWhat it is: x")).toEqual({
      now: "READY (prism 4a01b62).", left: ["Owner runs it.", "triage verifies."],
    });
  });

  it("takes a dated Now and a one-line Left", () => {
    expect(ticketBrief("Owner said so.\n\nNow (2026-11-28 ~19:40): unblocked.\nLeft: Owner runs it (installs are operator-only).")).toEqual({
      now: "unblocked.", left: ["Owner runs it (installs are operator-only)."],
    });
  });

  it("stops the Left list at the next section", () => {
    expect(ticketBrief("Left:\n- one\n- two\nEvidence: screenshot")?.left).toEqual(["one", "two"]);
    expect(ticketBrief("Left:\n- one\n**What it is:** details")?.left).toEqual(["one"]);
    expect(ticketBrief("Left:\n- one\n__Evidence:__ details")?.left).toEqual(["one"]);
  });

  it("collects multi-line Now paragraphs until blank line or next section", () => {
    expect(ticketBrief("Now: first line\nsecond line\nLeft:\n1. next")).toEqual({
      now: "first line second line",
      left: ["next"],
    });
    expect(ticketBrief("**Now:** first line\nsecond line\n**Evidence:** x")).toEqual({
      now: "first line second line",
      left: [],
    });
  });

  it("is null for a ticket without the board's shape", () => {
    expect(ticketBrief("Just some text.")).toBeNull();
    expect(ticketBrief("Left:")).toBeNull();
  });
});
