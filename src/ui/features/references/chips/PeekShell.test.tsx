// @vitest-environment jsdom
// every peek has one maximum height; the header and the foot (with the
// reply composer) stay put and only the middle scrolls.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentsChange, CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { PeekComposer, PeekShell, revealInPeek } from "./PeekShell";
import { PeekDiscussion } from "./PeekDiscussion";
import { InlineDiscussionScope } from "./ReferencePeek";

const ports = vi.hoisted(() => ({ current: null as CommentsPort | null }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => ports.current }));

const chipsCss = readFileSync(resolve(__dirname, "chips.css"), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = chipsCss.match(new RegExp(`(?:^|\\n|,\\s*)${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`));
  if (!match) throw new Error(`no rule for ${selector}`);
  return match[1];
}

const part = (root: ParentNode, name: string) => root.querySelector<HTMLElement>(`[data-peek-part="${name}"]`);

afterEach(cleanup);

describe("PeekShell", () => {
  it("comes and goes like every small card, with no movement of its own", () => {
    expect(rule(".lens-hovercard-content.lens-peek")).not.toMatch(/animation/);
  });

  it("keeps the header and foot outside the one scrolling middle", () => {
    render(
      <PeekShell head={<h3>T-842 header</h3>} foot={<div className="lens-peek-foot"><button type="button">Close</button></div>}>
        <p>Long middle content</p>
      </PeekShell>,
    );
    const shell = document.querySelector<HTMLElement>(".lens-peek-shell")!;
    const head = part(shell, "head")!;
    const body = part(shell, "body")!;
    const foot = part(shell, "foot")!;
    expect([...shell.children]).toEqual([head, body, foot]);
    expect(body.hasAttribute("data-peek-scroll")).toBe(true);
    expect(body.classList.contains("lens-peek-shell-body")).toBe(true);
    expect(head.textContent).toBe("T-842 header");
    expect(body.textContent).toBe("Long middle content");
    expect(foot.contains(screen.getByRole("button", { name: "Close" }))).toBe(true);
    expect(body.contains(head) || body.contains(foot)).toBe(false);
  });

  it("draws a composer from the middle in the foot, above the foot's actions", () => {
    render(
      <PeekShell head={<h3>Head</h3>} foot={<div className="lens-peek-foot">Actions</div>}>
        <section aria-label="discussion">
          <p>Entry</p>
          <PeekComposer className="composer"><input aria-label="Reply" /></PeekComposer>
        </section>
      </PeekShell>,
    );
    const input = screen.getByRole("textbox", { name: "Reply" });
    const foot = part(document, "foot")!;
    expect(foot.contains(input)).toBe(true);
    expect(screen.getByRole("region", { name: "discussion" }).contains(input)).toBe(false);
    expect(foot.firstElementChild?.classList.contains("lens-peek-shell-composer")).toBe(true);
    expect(foot.firstElementChild?.contains(input)).toBe(true);
    expect(foot.lastElementChild?.textContent).toBe("Actions");
  });

  it("draws a composer in place outside a peek", () => {
    render(<section aria-label="inline"><PeekComposer className="composer"><input aria-label="Reply" /></PeekComposer></section>);
    expect(screen.getByRole("region", { name: "inline" }).contains(screen.getByRole("textbox", { name: "Reply" }))).toBe(true);
    expect(document.querySelector(".composer")).toBeNull();
  });

  it("scrolls the middle just enough to show a panel that opened below the fold", () => {
    render(<PeekShell head={<h3>Head</h3>}><div style={{ height: 900 }} /><div data-testid="panel">Panel</div></PeekShell>);
    const body = part(document, "body")!;
    const panel = screen.getByTestId("panel");
    body.getBoundingClientRect = () => ({ top: 100, bottom: 400 } as DOMRect);
    panel.getBoundingClientRect = () => ({ top: 900, bottom: 980 } as DOMRect);
    revealInPeek(panel);
    expect(body.scrollTop).toBe(580);
  });
});

describe("the peek frame's one maximum height (chips.css)", () => {
  it("caps every peek at min(60vh, the room on its side) and clips to the shell", () => {
    const frame = rule(".lens-hovercard-content.lens-peek");
    expect(frame).toMatch(/--peek-max-height:\s*min\(60vh,\s*var\(--radix-hover-card-content-available-height,\s*60vh\)\)/);
    expect(frame).toMatch(/max-height:\s*var\(--peek-max-height\)/);
    expect(frame).toMatch(/overflow:\s*hidden/);
    expect(frame).toMatch(/flex-direction:\s*column/);
  });

  it("scrolls only the middle: vertical, never sideways; header and foot keep their size", () => {
    const body = rule(".lens-peek-shell-body");
    expect(body).toMatch(/overflow-y:\s*auto/);
    expect(body).toMatch(/overflow-x:\s*hidden/);
    expect(body).toMatch(/min-height:\s*0/);
    expect(body).not.toMatch(/scrollbar-(?:width|color)/);
    expect(rule(".lens-peek-shell-head")).toMatch(/flex:\s*none/);
    const wrapper = rule(".lens-hovercard-content.lens-peek > div");
    expect(wrapper).toMatch(/min-height:\s*0/);
    expect(wrapper).not.toMatch(/flex:\s*1/);
  });

  it("has no other peek-level maximum height or whole-card scroller", () => {
    const blocks = [...chipsCss.matchAll(/([^{}]+)\{([^}]*)\}/g)];
    const frameLevel = blocks.filter(([, selector]) =>
      selector.split(",").some(sel => /(?:^|\s)(?:\.lens-hovercard-content)?\.lens-peek(?:\[[^\]]*\])*\s*$/.test(sel.trim())));
    const capped = frameLevel.filter(([, , body]) => /max-height|overflow(?:-y)?:\s*auto/.test(body));
    expect(capped.map(([, selector]) => selector.trim().split("\n").pop())).toEqual([".lens-hovercard-content.lens-peek"]);
  });
});

describe("message copy reveal in a peek's middle (Worker hold)", () => {
  const reveal = () => {
    const match = chipsCss.match(/([^{}]*\.lens-peek-msg-copy,\s*\.lens-peek-msg-copy:focus-visible)\s*\{([^}]*)\}/);
    expect(match?.[2]).toMatch(/opacity:\s*1/);
    return match![1].replace(/\/\*[\s\S]*?\*\//g, "").trim();
  };

  it("covers the continuation row a standalone message's text moved into", () => {
    expect(reveal()).toMatch(/:is\([^)]*\.lens-peek-row-cont[^)]*\):is\(:hover, :focus-within\) \.lens-peek-msg-copy/);
    expect(reveal()).toMatch(/\.lens-peek-msg-copy:focus-visible$/);
  });

  it.each(["hover", "focus-within"])("reveals the copy button on %s of the row, header row or continuation", state => {
    const selector = reveal().replace(/:hover/g, "[data-hover]").replace(/:focus-within/g, "[data-focus-within]");
    for (const wrapper of ["lens-peek-row", "lens-peek-row-cont", "lens-agent-peek-msg"]) {
      document.body.innerHTML = `<div class="${wrapper}"><div class="lens-peek-text"><button class="lens-peek-msg-copy"></button></div></div>`;
      const copy = document.querySelector<HTMLElement>(".lens-peek-msg-copy")!;
      expect(copy.matches(selector)).toBe(false);
      document.querySelector(`.${wrapper}`)!.setAttribute(`data-${state}`, "");
      expect(copy.matches(selector)).toBe(true);
    }
    document.body.innerHTML = "";
  });
});

describe("a discussion inside a peek", () => {
  const subject = { kind: "task", taskId: "task-1", alias: "T-1" } satisfies CommentSubjectInput;
  const listeners = new Set<(change: CommentsChange) => void>();
  beforeEach(() => {
    const entries = Array.from({ length: 2 }, (_, index) => ({
      id: `e${index}`, threadId: "t1", alias: `TH-1#${index}`, number: index, author: { kind: "user", label: "You" },
      provenance: "local", body: `Comment ${index}`, createdAt: Date.now(), delivery: [],
    }));
    ports.current = {
      subjectKey: () => "task-1",
      listTaskSummaries: vi.fn(async () => [{ taskId: "task-1", count: 2 }]),
      listDecisionSummaries: vi.fn(async () => []),
      listThreads: vi.fn(async () => ({
        threads: [{ thread: { id: "t1", alias: "TH-1", title: null, subjectAlias: "T-1", entryCount: 2, createdAt: 0, closedAt: null, state: "open" },
          entries, olderEntries: null }],
        olderThreads: null, subjectClosed: null,
      })),
      openThread: vi.fn(), appendComment: vi.fn(), listRecipients: vi.fn(async () => []),
      subscribe: (listener: (change: CommentsChange) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    } as unknown as CommentsPort;
  });

  it("scrolls the comments in the middle and keeps the reply box in the foot", async () => {
    render(
      <InlineDiscussionScope>
        <PeekDiscussion subject={subject} alias="T-1"
          renderFooter={toggle => <div className="lens-peek-foot">{toggle}</div>}
          layout={(panel, footer) => <PeekShell head={<h3>T-1</h3>} foot={footer}><p>Description</p>{panel}</PeekShell>} />
      </InlineDiscussionScope>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Discussion, 2 comments" }));
    const reply = await screen.findByRole("textbox", { name: "Reply or ask on T-1" });
    const body = part(document, "body")!;
    const foot = part(document, "foot")!;
    const discussion = screen.getByRole("region", { name: "T-1 discussion" });
    expect(body.contains(discussion)).toBe(true);
    expect(body.contains(screen.getByText("Comment 1"))).toBe(true);
    expect(foot.contains(reply)).toBe(true);
    expect(discussion.contains(reply)).toBe(false);
    expect(foot.contains(screen.getByRole("button", { name: "Discussion, 2 comments" }))).toBe(true);
  });
});
