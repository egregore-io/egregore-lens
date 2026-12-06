import { describe, expect, it } from "vitest";
import type { MentionCandidate } from "@/ui/features/comments/CommentMentions";
import { extractNoteMentions } from "./reviewMentions";

const candidates: MentionCandidate[] = [
  {
    key: "agent-trisha",
    label: "Trisha Chen",
    seed: "trisha-chen",
    pm: true,
    projectId: "proj-1",
  },
];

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
        [{ body: "@alice and (@bob) plus @Trisha Chen" }],
        candidates,
      ),
    ).toEqual([
      { label: "Trisha Chen", seed: "trisha-chen", projectId: "proj-1" },
      { label: "alice", seed: "alice", projectId: null },
      { label: "bob", seed: "bob", projectId: null },
    ]);
  });
});
