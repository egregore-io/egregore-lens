// @vitest-environment jsdom
// The reference cap is per CHAT ROW, enforced at the output: the first
// REFERENCE_LINK_LIMIT references of a turn, in document order, are live;
// every later one renders as its plain text. The budget is shared by every
// Markdown instance inside the row (a turn's notification cards each render
// their own Markdown), whatever the formatting (emphasis, strong, mixed), and
// stays the same across rerenders. A code span that is exactly one ticket,
// absolute or ~/ path, or http(s) URL is a reference link inside that budget.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { ReferenceText } from "./ReferenceLink";
import { REFERENCE_LINK_LIMIT } from "./references";

const { requestExplorerFileOpen } = vi.hoisted(() => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

beforeEach(() => {
  requestExplorerFileOpen.mockReset();
  installLensRuntime(createTestRuntime({
    workspace: { getUserHomePath: async () => "/home/operator" } as never,
  }));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

type Mode = "live" | "unattested" | "settled";

function row(content: string, mode: Mode) {
  return (
    <ChatTurn role="assistant" content={content} streaming={mode === "live"}
      metadata={mode === "settled" ? { markdownSettled: true } : {}} />
  );
}

const mentions = (from: number, count: number, wrap: (token: string) => string = (t) => t) =>
  Array.from({ length: count }, (_, i) => wrap(`T-${from + i}`)).join(" ");

const four = (wrap?: (token: string) => string) =>
  [mentions(1, 500, wrap), mentions(501, 500, wrap), mentions(1001, 500, wrap), mentions(1501, 500, wrap)].join("\n\n");

const buttons = (root: Element) => [...root.querySelectorAll("button.lens-ref-link")].map((b) => b.textContent);
const tokens = (root: Element) => (root.textContent ?? "").match(/T-\d+/g)?.length ?? 0;

async function rendered(content: string, mode: Mode, lastToken = "T-2000") {
  const view = render(row(content, mode));
  await waitFor(() => expect(view.container.textContent).toContain(lastToken), { timeout: 20_000 });
  await waitFor(() => expect(buttons(view.container).length).toBeGreaterThan(0), { timeout: 20_000 });
  await act(async () => undefined);
  return view;
}

describe.each([
  ["plain", undefined],
  ["emphasis", (t: string) => `_${t}_`],
  ["strong", (t: string) => `**${t}**`],
  ["mixed formatting", (t: string) => {
    const n = Number(t.slice(2));
    return [`_${t}_`, `**${t}**`, `*${t}*`, `~~${t}~~`, `***${t}***`][n % 5];
  }],
])("one row links at most the bound: %s", (_label, wrap) => {
  it.each<Mode>(["live", "unattested", "settled"])("%s: the first REFERENCE_LINK_LIMIT in order, the rest plain", async (mode) => {
    const view = await rendered(four(wrap), mode);
    const live = buttons(view.container);
    expect(live).toHaveLength(REFERENCE_LINK_LIMIT);
    expect(live[0]).toBe("T-1");
    expect(live[REFERENCE_LINK_LIMIT - 1]).toBe(`T-${REFERENCE_LINK_LIMIT}`);
    expect(tokens(view.container)).toBe(2000);
  }, 60_000);
});

describe("the row is the boundary", () => {
  it("four notification cards in one settled turn share one budget; their text stays whole", async () => {
    const card = (from: number) => `<notification source="watch-${from}" level="info">${mentions(from, 500)}</notification>`;
    const content = [card(1), card(501), card(1001), card(1501)].join("\n");
    const view = await rendered(content, "settled");
    expect(view.container.querySelectorAll(".lens-chat-turn")).toHaveLength(1);
    const notices = view.container.querySelectorAll(".lens-render-notification");
    expect(notices).toHaveLength(4);
    expect([...notices].map((notice) => tokens(notice))).toEqual([500, 500, 500, 500]);
    expect(buttons(view.container)).toHaveLength(REFERENCE_LINK_LIMIT);
  }, 60_000);

  it("rerendering the same turn keeps the same live set; growing it keeps the bound", async () => {
    const view = await rendered(four(), "live");
    const first = buttons(view.container);
    view.rerender(row(four(), "live"));
    await act(async () => undefined);
    expect(buttons(view.container)).toEqual(first);
    view.rerender(row(`${four()}\n\n${mentions(2001, 100)}`, "live"));
    await waitFor(() => expect(view.container.textContent).toContain("T-2100"));
    await act(async () => undefined);
    expect(buttons(view.container)).toEqual(first);
  }, 60_000);

  it("a few ordinary mentions in a turn all link", async () => {
    const view = render(row("Picked up T-21, _T-22_ and **T-23**.", "settled"));
    await waitFor(() => expect(buttons(view.container)).toEqual(["T-21", "T-22", "T-23"]));
  });
});

describe("a code span that is exactly one reference", () => {
  // A ~/ path links again: under this runtime's home.
  it("links a ticket, absolute and ~/ paths (with :line or #L) and an http(s) URL; nothing else", async () => {
    const content = [
      "Ticket `T-7`.",
      "Path `/home/operator/x/plan.md`, `/home/operator/x/plan.md:12`, `/home/operator/x/plan.md#L30` and `~/notes/today.md`.",
      "Web `https://example.org/a?b=1`, not `ftp://example.org/a`, `javascript:alert(1)` or `see /home/operator/x/plan.md`.",
    ].join("\n\n");
    const view = render(row(content, "settled"));

    // A whole-span reference is its chip (approved styles); a web address stays a link around its code.
    const whole = () => [...view.container.querySelectorAll(".lens-refchip, a")].filter((node) => !node.closest("code") && (node.classList.contains("lens-refchip") || node.querySelector("code")));
    await waitFor(() => expect(whole().length).toBe(6));
    expect(screen.getByRole("button", { name: "T-7" }).classList.contains("lens-refchip--ticket")).toBe(true);
    const hrefs = whole().filter((node) => node.tagName === "A").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/home/operator/x/plan.md",
      "/home/operator/x/plan.md:12",
      "/home/operator/x/plan.md#L30",
      "/home/operator/notes/today.md",
      "https://example.org/a?b=1",
    ]);
    for (const literal of ["ftp://example.org/a", "javascript:alert(1)", "see /home/operator/x/plan.md"]) {
      const code = [...view.container.querySelectorAll("code")].find((node) => node.textContent === literal)!;
      expect(code.closest("a, button")).toBeNull();
    }
    fireEvent.click(screen.getByText("/home/operator/x/plan.md:12"));
    expect(requestExplorerFileOpen).toHaveBeenCalledWith("/home/operator/x/plan.md");
  });

  it("counts inside the same row budget", async () => {
    const view = await rendered(`${mentions(1, REFERENCE_LINK_LIMIT)}\n\nThen \`/home/operator/x/plan.md\` and \`T-9999\`.`, "settled", "T-9999");
    expect(buttons(view.container)).toHaveLength(REFERENCE_LINK_LIMIT);
    const path = [...view.container.querySelectorAll("code")].find((node) => node.textContent === "/home/operator/x/plan.md")!;
    expect(path.closest("a")).toBeNull();
  }, 60_000);

  it("in a comment entry (plain text) too", () => {
    const { container } = render(<p><ReferenceText text="See `/home/operator/x/plan.md`, `T-4` and `https://example.org/z`." /></p>);
    expect(container.querySelectorAll("button.lens-ref-link")).toHaveLength(1);
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/home/operator/x/plan.md", "https://example.org/z"]);
    expect(container.textContent).toBe("See /home/operator/x/plan.md, T-4 and https://example.org/z.");
  });
});
