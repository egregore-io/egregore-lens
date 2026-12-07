import { describe, expect, it } from "vitest";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { MentionCandidate } from "@/ui/features/comments/CommentMentions";
import {
  extractNoteMentions,
  resolveReviewMentionTarget,
  REVIEW_MENTION_HINT,
} from "./reviewMentions";

const candidates: MentionCandidate[] = [
  {
    key: "agent-triage",
    label: "Triage Chen",
    seed: "triage-chen",
    pm: true,
    projectId: "proj-1",
  },
];

const workerOps: MentionCandidate = {
  key: "agent-bravo-ops",
  label: "bravo.ops",
  seed: "bravo-ops",
  pm: false,
  projectId: "proj-1",
};

const qualifiedWorkerOps: MentionCandidate = {
  key: "agent-bravo-ops-box",
  label: "bravo.ops@agent-box",
  seed: "bravo-ops-box",
  pm: false,
  projectId: "proj-1",
};

describe("extractNoteMentions", () => {
  it("emits a single chip for a multi-word known candidate without duplicating the first token", () => {
    expect(
      extractNoteMentions(
        [{ body: "Please check @Triage Chen on this section." }],
        candidates,
      ),
    ).toEqual([
      { label: "Triage Chen", seed: "triage-chen", projectId: "proj-1" },
    ]);
  });

  it("ignores punctuation email addresses like user+tag@example.com and user.@example.com", () => {
    expect(
      extractNoteMentions(
        [
          {
            body: "Send copy to user+tag@example.com and user.@example.com or plain@example.com.",
          },
        ],
        candidates,
      ),
    ).toEqual([]);
  });

  it("extracts fallback bare mentions after whitespace or opening punctuation", () => {
    expect(
      extractNoteMentions(
        [{ body: "@alice and (@bravo) plus (@Triage Chen)" }],
        candidates,
      ),
    ).toEqual([
      { label: "Triage Chen", seed: "triage-chen", projectId: "proj-1" },
      { label: "alice", seed: "alice", projectId: null },
      { label: "bravo", seed: "bravo", projectId: null },
    ]);
  });

  it("does not promote a qualified handle @worker.ops@agent-box to local @worker.ops before or after delayed roster load", () => {
    const entries = [{ body: "Check @bravo.ops@agent-box please" }];
    // Before delayed roster loads (empty candidates)
    expect(extractNoteMentions(entries, [])).toEqual([]);
    // After delayed roster loads with local bravo.ops
    expect(extractNoteMentions(entries, [workerOps])).toEqual([]);
    // Exact candidate match succeeds
    expect(extractNoteMentions(entries, [workerOps, qualifiedWorkerOps])).toEqual([
      { label: "bravo.ops@agent-box", seed: "bravo-ops-box", projectId: "proj-1" },
    ]);
  });

  it("strips trailing sentence periods in fallback mentions while still rejecting dotted qualified or double-dot tokens", () => {
    expect(extractNoteMentions([{ body: "Ping @bravo." }], [])).toEqual([
      { label: "bravo", seed: "bravo", projectId: null },
    ]);
    expect(extractNoteMentions([{ body: "Ping @bravo.ops." }], [])).toEqual([
      { label: "bravo.ops", seed: "bravo.ops", projectId: null },
    ]);
    expect(extractNoteMentions([{ body: "Ping @bravo.ops@agent-box." }], [])).toEqual([]);
    expect(extractNoteMentions([{ body: "Ping @bravo..ops" }], [])).toEqual([]);
  });
});

describe("resolveReviewMentionTarget", () => {
  const coordinator: CommentDeliveryTarget = {
    linkId: "link-triage",
    label: "triage",
    state: "online",
    recipient: { projectId: "", kind: "file-owner:lens.nexus", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  };
  const worker: CommentDeliveryTarget = {
    linkId: "link-bravo",
    label: "bravo",
    state: "online",
    recipient: { projectId: "", kind: "file-owner:lens.nexus", source: "http://127.0.0.1:4100", targetId: "a_bravo" },
  };
  const shadowedCoordinator: CommentDeliveryTarget = {
    ...coordinator,
    linkId: "link-triage-shadow",
    shadowedByRoster: true,
  };

  it("matches exact @mention labels case-insensitively while ignoring shadowed duplicates and emails", () => {
    expect(REVIEW_MENTION_HINT).toBe("To send to an agent, type @");
    expect(resolveReviewMentionTarget("@Triage make this blue", [coordinator, shadowedCoordinator, worker])).toEqual(coordinator);
    expect(resolveReviewMentionTarget("plain note without mention", [coordinator, worker])).toBeNull();
    expect(resolveReviewMentionTarget("email triage@example.com instead", [coordinator, worker])).toBeNull();
    expect(resolveReviewMentionTarget("ping @unknown agent", [coordinator, worker])).toBeNull();
  });

  it("refuses ambiguous duplicate labels rather than guessing", () => {
    const duplicateWorker: CommentDeliveryTarget = { ...worker, linkId: "link-bravo-2" };
    expect(resolveReviewMentionTarget("@bravo check this", [worker, duplicateWorker])).toBeNull();
  });
});
