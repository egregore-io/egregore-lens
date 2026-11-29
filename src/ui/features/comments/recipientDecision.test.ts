import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentThreadState } from "./useCommentThreads";
import { defaultDecision, REMOVALS_UNKNOWN, SAVE_ONLY } from "./recipientDecision";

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
const ASSIGNEE = target("bravo");

function delivery(overrides: Partial<CommentDelivery> = {}): CommentDelivery {
  return {
    loading: false,
    targets: [ASKER, PM, ASSIGNEE],
    askerLinkId: ASKER.linkId,
    projectManagerLinkId: PM.linkId,
    assigneeLinkId: ASSIGNEE.linkId,
    unavailableReason: null,
    send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m1" })),
    ...overrides,
  };
}

function threadState(overrides: Partial<CommentThreadState> = {}): CommentThreadState {
  return {
    thread: {
      id: "th1",
      alias: "TH-1",
      state: "open",
      title: null,
      subjectAlias: "T-1",
      entryCount: 1,
      createdAt: 1000,
      closedAt: null,
    },
    entries: [],
    olderEntries: null,
    loadingOlder: false,
    recipients: [],
    removedRecipients: [],
    repliers: [],
    recipientsLoaded: true,
    membershipKnown: true,
    removalsKnown: true,
    recipientsError: null,
    busy: null,
    sending: {},
    deliveryNotices: {},
    recipientNotices: {},
    error: null,
    ...overrides,
  };
}

describe("defaultDecision asker precedence", () => {
  it("prefers asker over project manager and assignee on a new thread", () => {
    expect(defaultDecision(delivery(), null)).toEqual({ targets: [ASKER], note: null, registers: true });
    expect(defaultDecision(delivery({ askerLinkId: null }), null)).toEqual({ targets: [PM], note: null, registers: true });
    expect(defaultDecision(delivery({ askerLinkId: null, projectManagerLinkId: null }), null)).toEqual({
      targets: [ASSIGNEE],
      note: null,
      registers: true,
    });
  });

  it("prefers asker on an empty thread with known removals, and skips asker when explicitly removed", () => {
    expect(defaultDecision(delivery(), threadState())).toEqual({ targets: [ASKER], note: null, registers: true });
    const removedAsker = threadState({
      removedRecipients: [{ ...ASKER.recipient, id: "r1", label: ASKER.label, removed: true }],
    });
    expect(defaultDecision(delivery(), removedAsker)).toEqual({ targets: [PM], note: null, registers: true });
    const removedBoth = threadState({
      removedRecipients: [
        { ...ASKER.recipient, id: "r1", label: ASKER.label, removed: true },
        { ...PM.recipient, id: "r2", label: PM.label, removed: true },
      ],
    });
    expect(defaultDecision(delivery(), removedBoth)).toEqual({ targets: [ASSIGNEE], note: null, registers: true });
    const removedAll = threadState({
      removedRecipients: [
        { ...ASKER.recipient, id: "r1", label: ASKER.label, removed: true },
        { ...PM.recipient, id: "r2", label: PM.label, removed: true },
        { ...ASSIGNEE.recipient, id: "r3", label: ASSIGNEE.label, removed: true },
      ],
    });
    expect(defaultDecision(delivery(), removedAll)).toEqual(SAVE_ONLY);
  });

  it("never offers asker when removals are unknown or when a registered recipient already exists", () => {
    expect(defaultDecision(delivery(), threadState({ removalsKnown: false }))).toEqual({
      targets: undefined,
      note: REMOVALS_UNKNOWN,
      registers: false,
    });
    const registered = threadState({
      recipients: [{ ...ASSIGNEE.recipient, id: "r1", label: ASSIGNEE.label, removed: false }],
    });
    expect(defaultDecision(delivery(), registered)).toEqual({ targets: [ASSIGNEE], note: null, registers: false });
  });
});
