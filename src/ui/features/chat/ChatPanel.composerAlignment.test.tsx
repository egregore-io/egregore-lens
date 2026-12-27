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
  it("makes room for a line more in the message box before the next picture", () => {
    const watchers: { node: Element; changed: ResizeObserverCallback }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private changed: ResizeObserverCallback) {}
      observe(node: Element) { watchers.push({ node, changed: this.changed }); }
      disconnect() {}
    });
    const { container } = mount();
    const chrome = watchers.find(({ node }) => node.classList.contains("lens-chat-shell-bottom-chrome"))!;
    const room = () => container.querySelector<HTMLElement>(".lens-chat-shell-occlusion-bottom")!.style.height;
    chrome.changed([{ borderBoxSize: [{ blockSize: 171.2, inlineSize: 600 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(room()).toBe("172px");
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

  it("uses pane container queries for status summary and clamps empty-draft composer above the status dock", async () => {
    const css = readFileSync("src/ui/features/chat/chat-shell.css", "utf8");
    const root = postcss.parse(css);
    let containerType: string | undefined;
    let emptyBottom: string | undefined;
    let emptyHeroBottom: string | undefined;
    let statusGridCols: string | undefined;
    let summaryMaxWidth: string | undefined;
    let summaryContainerRule: string | undefined;
    let summaryMediaCount = 0;

    root.walkRules((rule) => {
      if (rule.selector === ".lens-chat-shell-root") {
        rule.walkDecls("container-type", (decl) => {
          containerType = decl.value;
        });
      }
      if (rule.selector === '.lens-chat-shell-root[data-chat-empty="true"] .lens-chat-shell-bottom-chrome') {
        rule.walkDecls("bottom", (decl) => {
          emptyBottom = decl.value;
        });
      }
      if (rule.selector === '.lens-chat-shell-root[data-chat-empty="true"] .lens-chat-shell-empty-hero') {
        rule.walkDecls("bottom", (decl) => {
          emptyHeroBottom = decl.value;
        });
      }
      if (rule.selector === ".lens-chat-shell-status-bar") {
        rule.walkDecls("grid-template-columns", (decl) => {
          statusGridCols = decl.value;
        });
      }
      if (rule.selector === ".lens-chat-shell-status-summary") {
        const parent = rule.parent as { type?: string; name?: string; params?: string } | undefined;
        if (parent?.type === "atrule" && parent.name === "container") {
          summaryContainerRule = parent.params;
        } else if (parent?.type === "atrule" && parent.name === "media") {
          summaryMediaCount += 1;
        } else {
          rule.walkDecls("max-width", (decl) => {
            summaryMaxWidth = decl.value;
          });
        }
      }
    });

    expect(containerType).toBe("inline-size");
    expect(statusGridCols).toBe("auto minmax(0, 1fr) auto");
    expect(summaryMaxWidth).toBe("100%");
    expect(summaryContainerRule).toBe("(min-width: 36rem)");
    expect(summaryMediaCount).toBe(0);
    expect(emptyBottom).toContain("var(--lens-space-6)");
    expect(emptyHeroBottom).toContain("var(--lens-space-6)");

    const { FooterStatusBar: ActualFooterStatusBar } = await vi.importActual<typeof import("./FooterStatusBar")>(
      "./FooterStatusBar",
    );
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "pane", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {} },
    });
    const footer = render(
      <ActualFooterStatusBar
        contract={buildFooterStatusContract({ chat: contract, emptyDraft: true, stalled: false, tokenMode: "current" })}
      />,
    );
    const leftCluster = footer.container.querySelector(".lens-chat-shell-status-start");
    expect(leftCluster).not.toBeNull();
    expect(leftCluster?.classList.contains("u-min-w-0")).toBe(true);
  });
});
