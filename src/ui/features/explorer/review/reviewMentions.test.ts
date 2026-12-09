import { describe, expect, it } from "vitest";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { MentionCandidate } from "@/ui/features/comments/CommentMentions";
import {
  extractNoteMentions,
  resolveReviewMentionTarget,
  resolveReviewMentionTargets,
  reviewMentionCandidates,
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

// T-1172 r2: the standalone mock-up recipients as the cross-project hook builds them.
describe("standalone review mentions over the live roster", () => {
  const GATEWAY = "http://127.0.0.1:4100";
  const roster = (label: string, agentId: string): CommentDeliveryTarget => {
    const direct = { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId, node: null };
    return {
      linkId: JSON.stringify(["file-owner:lens.nexus", GATEWAY, `["${agentId}",null]`]),
      label, state: "online", direct,
      recipient: { projectId: "", kind: "file-owner:lens.nexus", source: GATEWAY, targetId: `["${agentId}",null]` },
    };
  };
  const projectLink = (label: string, projectId: string, targetId: string, extra: Partial<CommentDeliveryTarget> = {}) => ({
    linkId: `link-${projectId}-${label}`, label, state: "online" as const,
    recipient: { projectId, kind: "nexus-agent", source: GATEWAY, targetId },
    ...extra,
  });
  const agents = [
    ["Orbit", "a_s_012345675f3c0759157b4f5fbbf9419a"], ["Orst", "a_orst"], ["nel", "a_nel"], ["nimbus", "a_nimbus"],
    ["vector", "a_vector"], ["Timber", "a_timber"], ["triage", "a_triage"],
  ] as const;
  const live = agents.map(([label, id]) => roster(label, id));
  // Project links as useCrossProjectCommentDelivery returns them after shadowing:
  // a link saved before a relaunch keeps its old agent id, resolves by name and
  // stays online, so the roster cannot shadow it. A current-id link is shadowed.
  const targets: CommentDeliveryTarget[] = [
    ...live,
    projectLink("Orbit", "egregore-lens", "a_s_old_orbit_session"),
    projectLink("nimbus", "egregore-nexus", "a_s_old_nimbus_session"),
    projectLink("nimbus", "egregore-lens", "a_nimbus", { shadowedByRoster: true }),
    projectLink("triage", "egregore-lens", "a_triage", { shadowedByRoster: true }),
    projectLink("vector", "egregore-nexus", "a_s_gone", { state: "unavailable", shadowedByRoster: true }),
  ];

  it("offers and resolves every live local roster agent, also when a stale project link shares the name", () => {
    const offered = reviewMentionCandidates(targets).map((candidate) => candidate.label);
    for (const [index, [label]] of agents.entries()) {
      expect(offered).toContain(label);
      expect(resolveReviewMentionTarget(`@${label} please look`, targets)).toBe(live[index]);
      expect(resolveReviewMentionTarget(`@${label.toLowerCase()} please look`, targets)).toBe(live[index]);
    }
  });

  it("orders mentions by the real @mention, not an email or a longer name that starts the same", () => {
    const or = roster("Or", "a_or");
    const withOr = [...targets, or];
    // P2 (nimbus): "foo@triage.dev" is not a mention, and "@Orbit" is not where "@Or" is written.
    expect(resolveReviewMentionTargets("mail foo@triage.dev, then @Orbit, then @triage", targets))
      .toEqual([live[0], live[6]]);
    expect(resolveReviewMentionTargets("@Orbit first, then @Timber, then @Or", withOr)).toEqual([live[0], live[5], or]);
  });

  it("resolves every agent a comment mentions, in the order they are written", () => {
    const body = "trying to add someone else like @Orbit however Orbit doesnt resolve @triage";
    expect(resolveReviewMentionTargets(body, targets)).toEqual([live[0], live[6]]);
    expect(resolveReviewMentionTarget(body, targets)).toBe(live[0]);
    expect(resolveReviewMentionTargets("@triage and @Timber and @triage again", targets)).toEqual([live[6], live[5]]);
  });
});
