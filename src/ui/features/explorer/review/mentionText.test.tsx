// @vitest-environment jsdom
import { reviewEntry } from "./reviewEntryTestKit";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MentionText, type MentionCandidate } from "@/ui/features/comments/CommentMentions";
import { ReviewNoteCard } from "./ReviewNoteCard";
import { ReviewNotesRail } from "./ReviewNotesRail";
import type { ReviewNote } from "./reviewTypes";

// (coordinator 12-09): a note saved with no explicit mention is stored led by
// "@owner". That text must always render as the owner's agent chip, never as raw "@owner".

afterEach(cleanup);

const coordinator: MentionCandidate = { key: "link-triage", label: "triage", seed: "a_triage", pm: false, projectId: null };
const worker: MentionCandidate = { key: "link-bot", label: "bot", seed: "a_bot", pm: false, projectId: null };
const control = { candidates: [coordinator, worker], reachOf: () => ({ notified: true, reason: null }), onPick: vi.fn() };

function textNodes(el: Element): string[] {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) out.push(node.textContent ?? "");
    else if (!(node instanceof Element && node.classList.contains("lens-comments-mention-chip"))) node.childNodes.forEach(walk);
  };
  walk(el);
  return out;
}

it("renders every known @mention as the agent chip in place, and leaves unknown or qualified names as text", () => {
  const { container } = render(
    <p>
      <MentionText text="@triage tighten this, ask @bot and @bot.ops@other-computer or a@b.com" candidates={[coordinator, worker]} />
    </p>,
  );
  const chips = container.querySelectorAll(".lens-comments-mention-chip");
  expect([...chips].map((chip) => chip.textContent)).toEqual(["@triage", "@bot"]);
  // The owner's lead mention is the first thing in the line.
  expect(container.querySelector("p")!.firstElementChild).toBe(chips[0]);
  const plain = textNodes(container.querySelector("p")!).join("");
  expect(plain).not.toMatch(/(^|\s)@(triage|bot)(\s|$)/);
  expect(plain).toContain("@bot.ops@other-computer");
  expect(plain).toContain("a@b.com");
});

const note: ReviewNote = {
  id: "t1",
  number: 1,
  version: 1,
  anchor: { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
  entries: [reviewEntry({ author: "You", authorType: "user", body: "@triage tighten this", time: "now" })],
  resolved: false,
  state: "unsent",
};

it("a saved note led by the owner's mention shows the owner's chip first on its card, never the raw text", () => {
  render(
    <ReviewNoteCard
      note={note}
      draftPlace="file"
      number={1}
      ready={false}
      showPage={false}
      busy={false}
      mentions={control}
      onClose={vi.fn()}
      onReplyDraft={vi.fn()}
      onDelete={vi.fn()}
      onResolve={vi.fn()}
      onKeep={vi.fn()}
      onSubmit={vi.fn(async () => true)}
    />,
  );
  const card = screen.getByRole("dialog", { name: "Note 1" });
  const line = within(card).getByText("tighten this", { exact: false }).closest("p")!;
  expect(line.firstElementChild?.classList.contains("lens-comments-mention-chip")).toBe(true);
  expect(line.firstElementChild?.textContent).toBe("@triage");
  expect(textNodes(line).join("")).not.toContain("@triage");
});

it("the Notes rail row shows the owner's chip in the note's summary, never the raw text", () => {
  render(
    <ReviewNotesRail
      notes={[note]}
      activeId={null}
      onJump={vi.fn()}
      mentions={control}
      pages={1}
      version={1}
    />,
  );
  const summary = screen.getByRole("button", { name: /tighten this/ }).querySelector(".review-summary")!;
  expect(summary.firstElementChild?.textContent).toBe("@triage");
  expect(textNodes(summary).join("")).not.toContain("@triage");
});

// r1.1 #6 (real-app check at 630 px): the card head showed "You · revision 1" truncated to "Y…" beside the
// badge that every waiting note now carries. The author is already on each entry; the head shows
// the version, as the mock-up does ("revision 3").
it("the saved card's head shows the note's version, not its author", () => {
  render(
    <ReviewNoteCard
      note={{ ...note, version: 3 }}
      draftPlace="file"
      number={1}
      ready={false}
      showPage={false}
      busy={false}
      mentions={control}
      onClose={vi.fn()}
      onReplyDraft={vi.fn()}
      onDelete={vi.fn()}
      onResolve={vi.fn()}
      onKeep={vi.fn()}
      onSubmit={vi.fn(async () => true)}
    />,
  );
  const card = screen.getByRole("dialog", { name: "Note 1" });
  expect(card.querySelector(".review-card-head .review-card-meta")?.textContent).toBe("v3");
  expect(within(card).getByText("You")).toBeTruthy();
});

// r1.1 #7 (real-app check): a chip inside a saved note's text is MentionText's inline chip, marked
// so the stylesheet sizes it to the running text (commentThreadsStyles.test pins the rule).
it("MentionText's chips are inline chips", () => {
  const { container } = render(<p><MentionText text="@triage tighten this" candidates={[coordinator]} /></p>);
  expect(container.querySelector(".lens-comments-mention-chip")?.getAttribute("data-inline")).toBe("true");
});
