// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildFooterStatusContract } from "@/ui/workbench/contracts";
import { ChatPanel } from "./ChatPanel";

vi.mock("./lens-copilot", () => ({ LensChatHistory: () => null }));
vi.mock("./FooterStatusBar", () => ({ FooterStatusBar: () => <div data-testid="status" /> }));

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(placement?: "below-composer" | "status-dock" | "hidden", composer = true) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "pane", scope: "primary" },
    transcript: { rows: [], messages: [] },
    composer: { inFlight: false, submit() {} },
  });
  const footerStatus = placement ? { contract: {
    ...buildFooterStatusContract({ chat: contract, emptyDraft: false, stalled: false, tokenMode: "current" }),
    placement,
  } } : undefined;
  return render(<ChatPanel contract={contract} composer={composer ? <div>Input</div> : undefined} footerStatus={footerStatus} />);
}

describe("composer baseline across chat adapters", () => {
  it("reserves the status baseline when an adapter has a composer but no footer", () => {
    const view = mount();
    expect(view.container.querySelector(".lens-chat-shell-bottom-chrome-inner")?.getAttribute("data-reserve-status-space")).toBe("true");
    expect(view.queryByTestId("status")).toBeNull();
  });
  it.each(["below-composer", "status-dock", "hidden"] as const)("does not double-space or override explicit %s seating", placement => {
    const view = mount(placement);
    expect(view.container.querySelector("[data-reserve-status-space='true']")).toBeNull();
  });
  it("does not reserve space without a composer", () => {
    const view = mount(undefined, false);
    expect(view.container.querySelector("[data-reserve-status-space='true']")).toBeNull();
  });
  it("uses the same design token as the real status row", () => {
    const root = postcss.parse(readFileSync("src/ui/features/chat/chat-shell.css", "utf8"));
    let reserved: string | undefined;
    let statusHeight: string | undefined;
    root.walkRules(rule => {
      if (rule.selector.includes('[data-reserve-status-space="true"]')) rule.walkDecls("padding-bottom", decl => { reserved = decl.value; });
      if (rule.selector === ".lens-chat-shell-status-bar") rule.walkDecls("height", decl => { statusHeight = decl.value; });
    });
    expect(reserved).toBe("var(--lens-space-6)");
    expect(reserved).toBe(statusHeight);
  });
});
