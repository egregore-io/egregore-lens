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
    key: "agent-trisha",
    label: "Trisha Chen",
    seed: "trisha-chen",
    pm: true,
    projectId: "proj-1",
  },
];

const bobOps: MentionCandidate = {
  key: "agent-bob-ops",
  label: "bob.ops",
  seed: "bob-ops",
  pm: false,
  projectId: "proj-1",
};

const qualifiedBobOps: MentionCandidate = {
  key: "agent-bob-ops-box",
  label: "bob.ops@agent-box",
  seed: "bob-ops-box",
  pm: false,
  projectId: "proj-1",
};

describe("extractNoteMentions", () => {
  it("emits a single chip for a multi-word known candidate without duplicating the first token", () => {
    expect(
      extractNoteMentions(
        [{ body: "Please check @Trisha Chen on this section." }],
        candidates,
      ),
    ).toEqual([
      { label: "Trisha Chen", seed: "trisha-chen", projectId: "proj-1" },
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
        [{ body: "@alice and (@bob) plus (@Trisha Chen)" }],
        candidates,
      ),
    ).toEqual([
      { label: "Trisha Chen", seed: "trisha-chen", projectId: "proj-1" },
      { label: "alice", seed: "alice", projectId: null },
      { label: "bob", seed: "bob", projectId: null },
    ]);
  });

  it("does not promote a qualified handle @bob.ops@agent-box to local @bob.ops before or after delayed roster load", () => {
    const entries = [{ body: "Check @bob.ops@agent-box please" }];
    // Before delayed roster loads (empty candidates)
    expect(extractNoteMentions(entries, [])).toEqual([]);
    // After delayed roster loads with local bob.ops
    expect(extractNoteMentions(entries, [bobOps])).toEqual([]);
    // Exact candidate match succeeds
    expect(extractNoteMentions(entries, [bobOps, qualifiedBobOps])).toEqual([
      { label: "bob.ops@agent-box", seed: "bob-ops-box", projectId: "proj-1" },
    ]);
  });

  it("strips trailing sentence periods in fallback mentions while still rejecting dotted qualified or double-dot tokens", () => {
    expect(extractNoteMentions([{ body: "Ping @bob." }], [])).toEqual([
      { label: "bob", seed: "bob", projectId: null },
    ]);
    expect(extractNoteMentions([{ body: "Ping @bob.ops." }], [])).toEqual([
      { label: "bob.ops", seed: "bob.ops", projectId: null },
    ]);
    expect(extractNoteMentions([{ body: "Ping @bob.ops@agent-box." }], [])).toEqual([]);
    expect(extractNoteMentions([{ body: "Ping @bob..ops" }], [])).toEqual([]);
  });
});

describe("resolveReviewMentionTarget", () => {
  const trisha: CommentDeliveryTarget = {
    linkId: "link-trisha",
    label: "trisha",
    state: "online",
    recipient: { projectId: "", kind: "file-owner:lens.nexus", source: "http://127.0.0.1:4100", targetId: "a_trisha" },
  };
  const bob: CommentDeliveryTarget = {
    linkId: "link-bob",
    label: "bob",
    state: "online",
    recipient: { projectId: "", kind: "file-owner:lens.nexus", source: "http://127.0.0.1:4100", targetId: "a_bob" },
  };
  const shadowedTrisha: CommentDeliveryTarget = {
    ...trisha,
    linkId: "link-trisha-shadow",
    shadowedByRoster: true,
  };

  it("matches exact @mention labels case-insensitively while ignoring shadowed duplicates and emails", () => {
    expect(REVIEW_MENTION_HINT).toBe("To send to an agent, type @");
    expect(resolveReviewMentionTarget("@Trisha make this blue", [trisha, shadowedTrisha, bob])).toEqual(trisha);
    expect(resolveReviewMentionTarget("plain note without mention", [trisha, bob])).toBeNull();
    expect(resolveReviewMentionTarget("email trisha@example.com instead", [trisha, bob])).toBeNull();
    expect(resolveReviewMentionTarget("ping @unknown agent", [trisha, bob])).toBeNull();
  });

  it("refuses ambiguous duplicate labels rather than guessing", () => {
    const dupBob: CommentDeliveryTarget = { ...bob, linkId: "link-bob-2" };
    expect(resolveReviewMentionTarget("@bob check this", [bob, dupBob])).toBeNull();
  });
});
