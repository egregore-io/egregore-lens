import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { recipientsDecision, SAVE_ONLY, WAITING } from "./recipientDecision";

const SOURCE = "http://127.0.0.1:4100";

function target(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`,
    label: name,
    state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
  };
}

const ASKER = target("triage");
const PM = target("ray");
const ASSIGNEE = target("bot");
const OTHER = target("navigator");

function delivery(overrides: Partial<CommentDelivery> = {}): CommentDelivery {
  return {
    loading: false,
    targets: [ASKER, PM, ASSIGNEE, OTHER],
    projectManagerLinkId: PM.linkId,
    // A task's owner is its assignee.
    ownerLinkId: ASSIGNEE.linkId,
    unavailableReason: null,
    send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m1" })),
    ...overrides,
  };
}

// the rule: a comment goes ONLY to the agents it @mentions plus the owner,
// who comes first. The asker and the project manager are no defaults, nor is anyone on
// the thread (registered or removed): no sticky membership. The composer's preview reads the
// typed text; the send resolves it again from live data at the click.
describe("recipientsDecision: who the text goes to, by the threads' rule", () => {
  it("goes to the owner alone, never the asker or the PM; no owner and no mention: Save only", () => {
    expect(recipientsDecision(delivery(), "")).toEqual({ targets: [ASSIGNEE], note: null });
    expect(recipientsDecision(delivery({ ownerLinkId: null }), "")).toEqual(SAVE_ONLY);
    expect(recipientsDecision(delivery({ ownerLinkId: null, projectManagerLinkId: PM.linkId }), "hello")).toEqual(SAVE_ONLY);
    // The asker and the PM get it only when mentioned; the owner leads, once, unless the text starts with a name.
    expect(recipientsDecision(delivery(), "look @ray @triage")).toEqual({ targets: [ASSIGNEE, PM, ASKER], note: null });
    expect(recipientsDecision(delivery(), "@ray @triage look")).toEqual({ targets: [PM, ASKER], note: null });
    expect(recipientsDecision(delivery(), "@bot @ray")).toEqual({ targets: [ASSIGNEE, PM], note: null });
    expect(recipientsDecision(delivery({ ownerLinkId: null }), "@triage")).toEqual({ targets: [ASKER], note: null });
  });

  it("shows only live agents: a mention or owner that is not live is not previewed as a recipient", () => {
    const gone = { ...OTHER, state: "unresolved" as const };
    expect(recipientsDecision(delivery({ targets: [ASKER, PM, ASSIGNEE, gone] }), "see @navigator @ghost")).toEqual({
      targets: [ASSIGNEE],
      note: "@navigator isn't a live agent. @ghost isn't a live agent.",
    });
    const ownerGone = { ...ASSIGNEE, state: "unavailable" as const };
    expect(recipientsDecision(delivery({ targets: [ASKER, PM, ownerGone, OTHER] }), "@navigator")).toEqual({
      targets: [OTHER],
      note: null,
    });
  });

  it("explains why delivery is unavailable without hiding explicit mention failures", () => {
    const reason = "This task has no project, so there is no agent to send it to.";
    const unscoped = delivery({
      targets: [], projectManagerLinkId: null, ownerLinkId: null, ownerId: "operator", unavailableReason: reason,
    });
    expect(recipientsDecision(unscoped, "")).toEqual({ targets: [], note: reason });
    expect(recipientsDecision(unscoped, "ask @ghost")).toEqual({
      targets: [], note: reason + " @ghost isn't a live agent.",
    });
  });

  it("waits only while the delivery loads; with no delivery it is Save only", () => {
    expect(recipientsDecision(delivery({ loading: true }), "@navigator")).toEqual(WAITING);
    expect(recipientsDecision(null, "@navigator")).toEqual(SAVE_ONLY);
  });
});
