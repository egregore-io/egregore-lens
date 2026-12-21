import { describe, expect, it } from "vitest";
import {
  humanAccountStatusLabel,
  humanActionOwnerLabel,
  humanAgentStatusLabel,
  humanAuthRoleLabel,
  humanDecisionAskerLabel,
  humanLocalActorName,
  humanPriorityLabel,
  humanTaskTypeLabel,
  humanTrustLevelLabel,
  humanUiPartLabel,
  humanVerdictLabel,
  humanizeEnumToken,
  isOpaqueAgentId,
  isOpaqueSessionId,
  shortPathLabel,
} from "./humanLabels";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import { resolveTicketOwnerTarget } from "@/stores/extensions/ticketClose";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";

describe("shared human labelers", () => {
  it("identifies opaque agent and session ids", () => {
    expect(isOpaqueAgentId("a_orion")).toBe(true);
    expect(isOpaqueAgentId("a_s_9f8e7d6c")).toBe(true);
    expect(isOpaqueAgentId("agt_01J9XYZ")).toBe(true);
    expect(isOpaqueAgentId("verifier")).toBe(false);
    expect(isOpaqueSessionId("s_aria")).toBe(true);
    expect(isOpaqueSessionId("aria")).toBe(false);
  });

  it("humanizes priorities, task types, UI parts, verdicts, and trust levels", () => {
    expect(humanPriorityLabel("urgent")).toBe("Urgent");
    expect(humanPriorityLabel("high")).toBe("High");
    expect(humanTaskTypeLabel("bug")).toBe("Bug");
    expect(humanTaskTypeLabel("feature")).toBe("Feature");
    expect(humanUiPartLabel("ui")).toBe("UI");
    expect(humanUiPartLabel("both")).toBe("Both");
    expect(humanUiPartLabel("none")).toBe("No UI");
    expect(humanVerdictLabel("PASS")).toBe("Passed");
    expect(humanVerdictLabel("HOLD")).toBe("Held");
    expect(humanTrustLevelLabel("trusted")).toBe("Trusted");
    expect(humanTrustLevelLabel("trusted", true)).toBe("Read-only");
    expect(humanizeEnumToken("ready_for_review")).toBe("Ready for review");
  });

  it("humanizes auth roles, account statuses, agent statuses, action owners, and paths", () => {
    expect(humanAuthRoleLabel("local_operator")).toBe("Owner");
    expect(humanAuthRoleLabel("remote_peer")).toBe("Linked peer");
    expect(humanAuthRoleLabel("agent")).toBe("Agent");
    expect(humanAccountStatusLabel("rate_limited")).toBe("Rate limited");
    expect(humanAccountStatusLabel("pending_signin")).toBe("Sign-in required");
    expect(humanAccountStatusLabel("active")).toBe("Ready");
    expect(humanAgentStatusLabel("in_progress")).toBe("Working");
    expect(humanAgentStatusLabel("held")).toBe("Paused");
    expect(humanAgentStatusLabel("status unknown")).toBe("Status unavailable");
    expect(humanActionOwnerLabel("unassigned")).toBe("Unassigned");
    expect(humanActionOwnerLabel("human")).toBe("You");
    expect(humanActionOwnerLabel("mixed")).toBe("Team");
    expect(shortPathLabel("/tmp/atlas-fixtures/atlas-core")).toBe("atlas-core");
  });

  it("maps local_user and opaque agent IDs cleanly in reviewEntryAuthor", () => {
    expect(reviewEntryAuthor({ type: "user", id: "local_user", label: "" })).toEqual({
      author: "You",
      authorType: "user",
    });
    expect(reviewEntryAuthor({ type: "user", id: "local_user", label: "" }, "Host")).toEqual({
      author: "Host",
      authorType: "user",
    });
    expect(reviewEntryAuthor({ type: "agent", id: "a_orion", label: "" })).toEqual({
      author: "Agent",
      authorType: "agent",
    });
    expect(reviewEntryAuthor({ type: "agent", id: "a_orion", label: "Orion" })).toEqual({
      author: "Orion",
      authorType: "agent",
    });
    expect(humanLocalActorName("local_user")).toBe("You");
  });

  it("resolves decision asker names instead of generic User or raw agent IDs", () => {
    const resolve = (id: string) =>
      id === "a_verifier" ? { name: "Verifier", unknown: false } : { name: "Unknown agent", unknown: true };
    expect(
      humanDecisionAskerLabel(
        { askedBy: { type: "user", id: "user", label: "User" }, asker: { kind: "agent", id: "a_verifier" } },
        resolve,
      ),
    ).toEqual({ label: "Verifier", isAgent: true });
    expect(
      humanDecisionAskerLabel({ askedBy: { type: "user", id: "user", label: "User" }, asker: null }, resolve),
    ).toEqual({ label: "You", isAgent: false });
    expect(
      humanDecisionAskerLabel(
        { askedBy: { type: "agent", id: "a_missing", label: "a_missing" }, asker: { kind: "agent", id: "a_missing" } },
        resolve,
      ),
    ).toEqual({ label: "Unknown agent", isAgent: true });
  });

  it("keeps raw a_* IDs out of ticket close notices and hints", () => {
    const emptyDelivery = {
      loading: false,
      targets: [],
      rosterTargets: [],
      send: async () => ({ status: "accepted" as const }),
    } as unknown as CommentDelivery;
    const res = resolveTicketOwnerTarget("a_s_9f8e7d6c", emptyDelivery);
    expect(res.status).toBe("unavailable");
    if (res.status === "unavailable") {
      expect(res.displayName).toBe("the assigned agent");
      expect(res.reason).toBe("The assigned agent is not linked to this project.");
      expect(res.reason).not.toContain("a_s_9f8e7d6c");
    }
  });
});
