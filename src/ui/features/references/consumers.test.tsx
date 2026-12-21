// @vitest-environment jsdom
// Every consumer of the reference linker against the same adversarial set
// (round four): one budget shared and spent in document order (prose, then a
// backticked reference after it); a caller's own "a" renderer never replaces
// the budget and still receives the author's links; an authored link and its
// title survive whatever its title says; code and URLs stay untouched.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { ReferenceText } from "./ReferenceLink";
import { REFERENCE_LINK_LIMIT } from "./references";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));
afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

const prose = Array.from({ length: REFERENCE_LINK_LIMIT }, (_, i) => `T-${i + 1}`).join(" ");
const tail = [
  "Then `T-9001`, `/home/operator/x/after.md` and [spec](https://example.org/spec \"lens-reference:ticket\").",
  "A URL https://example.org/issues/T-9002 and code:",
  "```\nT-9003 in code\n```",
].join("\n\n");
const content = `${prose}\n\n${tail}`;

// A caller's own link renderer, as the concierge and the wiki views have.
const callerLink = {
  a({ href, title, children }: { href?: string; title?: string; children?: ReactNode }) {
    return <a data-caller="yes" href={href} title={title}>{children}</a>;
  },
};

const live = (root: Element) =>
  root.querySelectorAll("button.lens-ref-link, a[href^='/home/'], a[href^='#lens-ref']").length;

function expectAdversarialSet(root: Element) {
  // Budget shared and spent in order: the 500 prose tickets, none after them.
  expect(live(root)).toBe(REFERENCE_LINK_LIMIT);
  const late = [...root.querySelectorAll("code")].find((code) => code.textContent === "T-9001");
  expect(late?.closest("a, button")).toBeNull();
  // The author's link and title, intact.
  const spec = root.querySelector("a[href='https://example.org/spec']");
  expect(spec?.getAttribute("title")).toBe("lens-reference:ticket");
  // URLs and code untouched.
  expect(root.querySelector("a[href='https://example.org/issues/T-9002']")).not.toBeNull();
  expect(root.textContent).toContain("T-9003 in code");
}

describe("every consumer, one adversarial set", () => {
  it("a chat turn", async () => {
    const view = render(<ChatTurn role="assistant" content={content} metadata={{ markdownSettled: true }} />);
    await waitFor(() => expect(live(view.container)).toBe(REFERENCE_LINK_LIMIT), { timeout: 20_000 });
    expectAdversarialSet(view.container);
  }, 60_000);

  it("a turn whose renderer has its own link component (concierge, wiki)", async () => {
    // Unsettled: parsed block by block, so a per-parse bound alone would not hold.
    const view = render(<ChatTurn role="assistant" content={content} assistantMarkdownComponents={callerLink} />);
    await waitFor(() => expect(live(view.container)).toBe(REFERENCE_LINK_LIMIT), { timeout: 20_000 });
    expectAdversarialSet(view.container);
    // The caller still renders the author's own link.
    expect(view.container.querySelector("a[href='https://example.org/spec']")?.getAttribute("data-caller")).toBe("yes");
  }, 60_000);

  it("a document (its own Markdown, its own link component)", async () => {
    const view = render(<StreamdownMarkdown content={content} components={callerLink} />);
    await waitFor(() => expect(live(view.container)).toBe(REFERENCE_LINK_LIMIT), { timeout: 20_000 });
    expectAdversarialSet(view.container);
  }, 60_000);

  it("plain text (board cards, comment entries): one budget in document order", () => {
    const view = render(<p><ReferenceText text={`${prose} \`T-9001\` https://example.org/issues/T-9002`} /></p>);
    expect(view.container.querySelectorAll("button.lens-ref-link")).toHaveLength(REFERENCE_LINK_LIMIT);
    expect(view.container.textContent).toContain("T-9001");
    expect(view.container.textContent).toContain("https://example.org/issues/T-9002");
  });
});
