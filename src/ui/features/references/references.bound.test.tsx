// @vitest-environment jsdom
// The reference work bound is per MESSAGE: one chat row links at most
// REFERENCE_LINK_LIMIT references in total, whether it renders live
// (streamed blocks), unattested or affirmatively settled (one parse), and
// however many paragraphs or lines it has. Text past the bound and every
// other link stay intact, as plain content.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { REFERENCE_LINK_LIMIT } from "./references";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

const mentions = (from: number, count: number) => Array.from({ length: count }, (_, i) => `T-${from + i}`).join(" ");

// Four paragraphs of 500 mentions each, links in the last one (past the bound).
const PARAGRAPHS = [
  mentions(1, 500),
  mentions(501, 500),
  mentions(1001, 500),
  `${mentions(1501, 500)} see https://example.org/after and [spec](https://example.org/spec).`,
].join("\n\n");

// The same mentions as lines and list items inside fewer blocks.
const MULTILINE = [
  `${mentions(1, 250)}\n${mentions(251, 250)}`,
  `- ${mentions(501, 500)}\n- ${mentions(1001, 500)}`,
  `> ${mentions(1501, 500)}\n\nsee https://example.org/after and [spec](https://example.org/spec).`,
].join("\n\n");

type Mode = "live" | "unattested" | "settled";

function row(content: string, mode: Mode) {
  return (
    <ChatTurn
      role="assistant"
      content={content}
      streaming={mode === "live"}
      metadata={mode === "settled" ? { markdownSettled: true } : {}}
    />
  );
}

async function settledDom(container: HTMLElement, lastToken: string) {
  await waitFor(() => expect(container.querySelector(".lens-chat-assistant-bounds")?.textContent ?? "").toContain(lastToken), { timeout: 20_000 });
  await waitFor(() => expect(container.querySelectorAll("a[href='https://example.org/spec']").length).toBe(1), { timeout: 20_000 });
}

function measure(container: HTMLElement) {
  const text = container.querySelector(".lens-chat-assistant-bounds")?.textContent ?? "";
  return {
    buttons: container.querySelectorAll("button.lens-ref-link").length,
    mentions: text.match(/T-\d+/g)?.length ?? 0,
    links: [...container.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((href) => href?.startsWith("https://example.org")),
  };
}

describe.each([
  ["paragraphs", PARAGRAPHS],
  ["multiline (lines, list items, a quote)", MULTILINE],
])("one message links at most the bound in total: %s", (_label, content) => {
  it.each<Mode>(["live", "unattested", "settled"])("the same total when %s, with the rest intact", async (mode) => {
    const { container } = render(row(content, mode));
    await settledDom(container, "T-2000");
    const seen = measure(container);
    expect(seen.buttons).toBe(REFERENCE_LINK_LIMIT);
    expect(seen.mentions).toBe(2000);
    expect(seen.links).toEqual(expect.arrayContaining(["https://example.org/after", "https://example.org/spec"]));
  }, 60_000);
});

describe("appending past the bound", () => {
  it("a live row that grows past the bound, re-renders and settles keeps the same total", async () => {
    const first = mentions(1, 300);
    const view = render(row(first, "live"));
    await waitFor(() => expect(view.container.querySelectorAll("button.lens-ref-link").length).toBe(300), { timeout: 20_000 });
    view.rerender(row(PARAGRAPHS, "live"));
    await settledDom(view.container, "T-2000");
    expect(measure(view.container).buttons).toBe(REFERENCE_LINK_LIMIT);
    view.rerender(row(PARAGRAPHS, "live"));
    await act(async () => undefined);
    expect(measure(view.container).buttons).toBe(REFERENCE_LINK_LIMIT);
    view.rerender(row(PARAGRAPHS, "settled"));
    await settledDom(view.container, "T-2000");
    expect(measure(view.container)).toMatchObject({ buttons: REFERENCE_LINK_LIMIT, mentions: 2000 });
  }, 60_000);
});
