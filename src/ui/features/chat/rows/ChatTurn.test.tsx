// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";
import { DELIVERY_FIRST_CHECK, DELIVERY_SECOND_CHECK } from "./DeliveryDoubleCheck";
import { ChatRowActionsContext, INERT_CHAT_ROW_ACTIONS } from "../quotes/chatReplies";
import { __resetOverlaysForTest, peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";

const { requestExplorerFileOpen, requestPaneActivation } = vi.hoisted(() => ({
  requestExplorerFileOpen: vi.fn(),
  requestPaneActivation: vi.fn(() => "rail-editor"),
}));

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation }));

const rowsCss = postcss.parse(
  readFileSync(
    join(process.cwd(), "src/ui/features/chat/rows/rows.css"),
    "utf8",
  ),
);

function declarationsFor(selector: string): Map<string, string> {
  const declarations = new Map<string, string>();
  rowsCss.walkRules((rule) => {
    if (rule.selector !== selector) return;
    rule.walkDecls((declaration) => {
      declarations.set(declaration.prop, declaration.value);
    });
  });
  return declarations;
}

describe("ChatTurn", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("fades in the first words of an answer once, not again when one leaves the chat and comes back at once", async () => {
    const all = new Map<string, Set<unknown>>();
    const marked = () => [...all.values()].reduce((sum, marks) => sum + marks.size, 0);
    vi.stubGlobal("CSS", { highlights: all, escape: (text: string) => text });
    vi.stubGlobal("Highlight", Set);
    vi.stubGlobal("StaticRange", class { constructor(made: object) { Object.assign(this, made); } });
    vi.stubGlobal("CSSStyleSheet", class { insertRule() {} });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("requestAnimationFrame", () => 1);
    Object.defineProperty(document, "adoptedStyleSheets", { configurable: true, writable: true, value: [] });
    Element.prototype.animate = (() => ({ playState: "running", cancel() {}, pause() {}, play() {} })) as unknown as typeof Element.prototype.animate;
    try {
      const began = Date.now();
      const row = (content: string) => <ChatTurn role="assistant" streaming rowId="answer" timestamp={began} content={content} />;
      const first = render(row("Just begun"));
      await screen.findByText("Just begun");
      await waitFor(() => expect(marked()).toBeGreaterThan(0));
      first.unmount();
      expect(marked()).toBe(0);

      const again = render(row("Just begun"));
      await screen.findByText("Just begun");
      expect(marked()).toBe(0);
      again.rerender(row("Just begun and going on"));
      await waitFor(() => expect(marked()).toBeGreaterThan(0));
    } finally {
      Reflect.deleteProperty(Element.prototype, "animate");
      vi.unstubAllGlobals();
    }
  });

  it.each(["user", "assistant"] as const)("offers only Quote on a settled %s turn", (role) => {
    const quoteRow = vi.fn();
    const replyToRow = vi.fn();
    render(
      <ChatRowActionsContext.Provider value={{ messageAction: "quote", quoteRow, replyToRow, activeReply: null, clearReply: vi.fn() }}>
        <div data-chat-row-id="regular-turn">
          <ChatTurn role={role} content="Current discussion" />
        </div>
      </ChatRowActionsContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Quote message" }));
    expect(quoteRow).toHaveBeenCalledExactlyOnceWith("regular-turn");
    expect(replyToRow).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
  });

  it("renders projected user image refs in the message bubble", () => {
    const Component = ChatTurn as unknown as (
      props: Record<string, unknown>,
    ) => ReactElement;
    const html = renderToStaticMarkup(
      <Component
        role="user"
        content="Describe the attached image."
        timestamp={1}
        metadata={{
          media_refs: [
            {
              media_kind: "image",
              mime_type: "image/png",
              label: "diagram.png",
              url: "data:image/png;base64,abc123",
            },
          ],
        }}
      />,
    );

    expect(html).toContain("Describe the attached image.");
    expect(html).toContain("lens-chat-user-media-thumb");
    expect(html).toContain('src="data:image/png;base64,abc123"');
    expect(html).toContain('alt="diagram.png"');
  });

  it("keeps short user prompts on one readable line against the transcript width", () => {
    render(<ChatTurn role="user" content="smoke" timestamp={1} />);

    const bubble = document.querySelector(".lens-chat-user-bubble");
    expect(bubble?.textContent).toBe("smoke");

    const declarations = declarationsFor(".lens-chat-user-bubble");
    expect(declarations.get("inline-size")).toBe("fit-content");
    expect(declarations.get("min-inline-size")).toBe("0");
    expect(declarations.get("max-inline-size")).toBe("min(85%, 42rem)");

    const bodyDeclarations = declarationsFor(
      ".lens-chat-item-bubble-end > .lens-chat-item-body",
    );
    expect(bodyDeclarations.get("inline-size")).toBe("100%");
  });

  it("keeps hidden user actions out of the vertical transcript flow", () => {
    render(<ChatTurn role="user" content="first" timestamp={1} />);

    expect(document.querySelector(".lens-chat-user-actions")).toBeTruthy();
    const turnDeclarations = declarationsFor(".lens-chat-turn-user");
    expect(turnDeclarations.get("flex-direction")).toBe("row");
    expect(turnDeclarations.get("justify-content")).toBe("flex-end");
    expect(turnDeclarations.get("padding-block")).toBe("var(--lens-space-1)");

    const actionDeclarations = declarationsFor(".lens-chat-user-actions");
    expect(actionDeclarations.get("order")).toBe("-1");
    expect(actionDeclarations.get("flex")).toBe("0 0 auto");
    expect(actionDeclarations.get("padding-right")).toBe("0");
  });

  it("renders sent Nexus attachment blocks as cards instead of raw text", async () => {
    const readToolImageThumbnail = vi
      .fn()
      .mockResolvedValue("data:image/jpeg;base64,AAAA");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readToolImageThumbnail,
      },
    });

    render(
      <ChatTurn
        role="user"
        content={[
          "Attachments:",
          "- image.png: /tmp/egregore-lens/attachments/image.png",
          "  thumbnail: /tmp/egregore-lens/attachments/image-thumb.jpg",
        ].join("\n")}
        timestamp={1}
      />,
    );

    await waitFor(() => {
      expect(readToolImageThumbnail).toHaveBeenCalledWith(
        "/tmp/egregore-lens/attachments/image-thumb.jpg",
      );
    });
    expect(screen.queryByText("Attachments:")).toBeNull();
    expect(
      screen.queryByText(
        "- image.png: /tmp/egregore-lens/attachments/image.png",
      ),
    ).toBeNull();
    expect(screen.getByRole("link", { name: /image\.png/u })).toBeTruthy();
    expect(screen.getByAltText("image.png").getAttribute("src")).toBe(
      "data:image/jpeg;base64,AAAA",
    );
  });

  it("marks retained assistant text as incomplete after terminal error", () => {
    const Component = ChatTurn as unknown as (
      props: Record<string, unknown>,
    ) => ReactElement;
    const html = renderToStaticMarkup(
      <Component
        role="assistant"
        content="Partial answer"
        timestamp={1}
        terminalStatus="error"
        terminalError="provider failed"
      />,
    );

    expect(html).toContain("lens-chat-assistant-status");
    expect(html).toContain('data-status="error"');
    expect(html).toContain("Response incomplete");
    expect(html).toContain("provider failed");
  });

  it("labels undo as a turn rewind with before-state tooltip", () => {
    render(
      <ChatTurn
        role="assistant"
        content="Done"
        timestamp={1}
        rewindDisabled={false}
        onUndo={async () => {}}
      />,
    );

    const undo = screen.getByLabelText("Undo this turn");
    expect(undo.getAttribute("title")).toBe(
      "Rewind to the state before this turn ran",
    );
  });

  it("passes the projected MIME type when reading extensionless local image blobs", async () => {
    const readImageDataUrl = vi
      .fn()
      .mockResolvedValue("data:image/png;base64,abc123");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readImageDataUrl,
      },
    });

    render(
      <ChatTurn
        role="user"
        content="Describe the attached image."
        timestamp={1}
        metadata={{
          media_refs: [
            {
              media_kind: "image",
              mime_type: "image/png",
              label: "diagram.png",
              path: "/tmp/session/media/blobs/extensionless-sha",
            },
          ],
        }}
      />,
    );

    await waitFor(() => {
      expect(readImageDataUrl).toHaveBeenCalledWith(
        "/tmp/session/media/blobs/extensionless-sha",
        "image/png",
      );
    });
    expect(
      (await screen.findByAltText("diagram.png")).getAttribute("src"),
    ).toBe("data:image/png;base64,abc123");
    fireEvent.click(
      screen.getByRole("button", { name: "Open attachment diagram.png" }),
    );
    // the thumbnail opens the image gallery, not the editor.
    expect(requestExplorerFileOpen).not.toHaveBeenCalled();
    expect(peekTopModalOverlay()?.ref).toMatchObject({
      kind: "chat-image-gallery",
      index: 0,
      images: [{ label: "diagram.png", localPath: "/tmp/session/media/blobs/extensionless-sha", mimeType: "image/png" }],
    });
    __resetOverlaysForTest();
  });

  it("renders canonical attachment blocks as attachment cards instead of raw text", async () => {
    const readToolImageThumbnail = vi
      .fn()
      .mockResolvedValue("data:image/jpeg;base64,AAAA");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readToolImageThumbnail,
      },
    });

    render(
      <ChatTurn
        role="assistant"
        content={[
          "please inspect",
          "",
          "Attachments:",
          "- wire.png: /home/user/Pictures/wire.png",
          "  thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
        ].join("\n")}
        timestamp={1}
      />,
    );

    await waitFor(() => {
      expect(readToolImageThumbnail).toHaveBeenCalledWith(
        "/tmp/lens-image-attachments/wire-thumb.jpg",
      );
    });
    expect(screen.queryByText("Attachments:")).toBeNull();
    expect(
      screen.queryByText("- wire.png: /home/user/Pictures/wire.png"),
    ).toBeNull();
    expect(screen.getByText("please inspect")).toBeTruthy();
    expect(screen.getByRole("link", { name: /wire\.png/u })).toBeTruthy();
    expect(screen.getByAltText("wire.png").getAttribute("src")).toBe(
      "data:image/jpeg;base64,AAAA",
    );
  });

  it("leaves malformed attachment-looking text untouched", () => {
    render(
      <ChatTurn
        role="assistant"
        content={[
          "I wrote this manually:",
          "",
          "Attachments:",
          "- wire.png: /home/user/Pictures/wire.png",
          "thumbnail: /tmp/not-canonical.jpg",
        ].join("\n")}
        timestamp={1}
      />,
    );

    expect(document.body.textContent).toContain("Attachments:");
    expect(document.body.textContent).toContain(
      "/home/user/Pictures/wire.png",
    );
  });

  it("skips re-renders of unchanged historical ChatTurn rows when metadata wrapper objects and stable callbacks stay equivalent", () => {
    const renderCalls = vi.fn();
    const transform = (text: string) => {
      renderCalls();
      return text;
    };
    const onBranchFromMessage = vi.fn(async () => {});
    const onEditFromMessage = vi.fn(async () => {});
    const onUndoFromMessage = vi.fn(async () => {});

    const { rerender } = render(
      <ChatTurn
        role="assistant"
        content="Historical reply"
        timestamp={100}
        metadata={{ author: { id: "a1", name: "organizer", kind: "agent" }, settled: true }}
        assistantMarkdownTransform={transform}
        messageOrdinal={1}
        messageId="m-1"
        onBranchFromMessage={onBranchFromMessage}
        onEditFromMessage={onEditFromMessage}
        onUndoFromMessage={onUndoFromMessage}
      />,
    );
    expect(renderCalls).toHaveBeenCalledTimes(1);

    // Fresh metadata object reference with identical contents + identical stable callbacks: must bail out.
    rerender(
      <ChatTurn
        role="assistant"
        content="Historical reply"
        timestamp={100}
        metadata={{ author: { id: "a1", name: "organizer", kind: "agent" }, settled: true }}
        assistantMarkdownTransform={transform}
        messageOrdinal={1}
        messageId="m-1"
        onBranchFromMessage={onBranchFromMessage}
        onEditFromMessage={onEditFromMessage}
        onUndoFromMessage={onUndoFromMessage}
      />,
    );
    expect(renderCalls).toHaveBeenCalledTimes(1);

    // Actual content change DOES re-render.
    rerender(
      <ChatTurn
        role="assistant"
        content="Updated reply"
        timestamp={100}
        metadata={{ author: { id: "a1", name: "organizer", kind: "agent" }, settled: true }}
        assistantMarkdownTransform={transform}
        messageOrdinal={1}
        messageId="m-1"
        onBranchFromMessage={onBranchFromMessage}
        onEditFromMessage={onEditFromMessage}
        onUndoFromMessage={onUndoFromMessage}
      />,
    );
    expect(renderCalls).toHaveBeenCalledTimes(2);
  });

  it("marks in-context delivery with one overlapping grey double check and keeps the single sent check", () => {
    const { container, unmount } = render(
      <ChatTurn role="user" content="Seen prompt" timestamp={1} metadata={{ outgoingStatus: "in_context", outgoingTier: "pact" }} />,
    );
    const inContext = container.querySelector('.lens-chat-user-delivery-status[data-delivery-status="in_context"]');
    expect(inContext?.getAttribute("aria-label")).toBe("In context");
    expect(inContext?.getAttribute("title")).toBe("In context · confirmed by pact");
    const check = inContext?.querySelector(".lens-chat-user-delivery-check");
    expect(check?.textContent).toBe("");
    const glyphs = check?.querySelectorAll("svg") ?? [];
    expect(glyphs).toHaveLength(1);
    expect(glyphs[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(glyphs[0]!.getAttribute("stroke")).toBe("currentColor");
    expect(glyphs[0]!.getAttribute("stroke-linecap")).toBe("round");
    expect(glyphs[0]!.getAttribute("stroke-linejoin")).toBe("round");
    expect(glyphs[0]!.querySelectorAll("path")).toHaveLength(1);
    unmount();

    const sent = render(<ChatTurn role="user" content="Sent prompt" timestamp={1} metadata={{ outgoingStatus: "sent" }} />);
    const sentStatus = sent.container.querySelector('.lens-chat-user-delivery-status[data-delivery-status="sent"]');
    expect(sentStatus?.getAttribute("aria-label")).toBe("Sent");
    expect(sentStatus?.querySelector(".lens-chat-user-delivery-check")?.textContent).toBe("✓");
    expect(sentStatus?.querySelector("svg")).toBeNull();

    // Both checks take the muted token.
    expect(declarationsFor(".lens-chat-user-delivery-label,\n  .lens-chat-user-delivery-check").get("color")).toBe("var(--lens-text-muted)");
  });

  it("draws the second check starting on the first check's long arm, so the strokes overlap", () => {
    const points = (d: string) => [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map(Number);
    // First check: M x0 y0, absolute corner, relative long arm.
    const [, , cx, cy, dx, dy] = points(DELIVERY_FIRST_CHECK);
    const [sx, sy, sCornerX] = points(DELIVERY_SECOND_CHECK);
    const ax = cx!, ay = cy!, bx = cx! + dx!, by = cy! + dy!;
    const t = Math.max(0, Math.min(1, ((sx! - ax) * (bx - ax) + (sy! - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
    const distance = Math.hypot(sx! - (ax + t * (bx - ax)), sy! - (ay + t * (by - ay)));
    // Stroke width is 2: a start within half a stroke of the first arm's centre line lies inside it.
    expect(distance).toBeLessThan(1);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThan(1);
    // The second check sits to the right of the first, not on top of it.
    expect(sCornerX!).toBeGreaterThan(cx!);
  });

  it("binds confirmation of an old Retry to the failed bubble the operator chose", async () => {
    const retryOutgoing = vi.fn();
    const timestamp = Date.now() - 11 * 60_000;
    const row = (outgoingRowId: string) => (
      <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, retryOutgoing }}>
        <ChatTurn
          role="user"
          content="Earlier instruction"
          timestamp={timestamp}
          metadata={{ outgoingStatus: "failed", outgoingRetryable: true, outgoingRowId }}
        />
      </ChatRowActionsContext.Provider>
    );
    const { rerender } = render(row("first"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("dialog").textContent).toContain(new Date(timestamp).toLocaleString());
    expect(screen.getByRole("dialog").textContent).toContain("Earlier instruction");
    rerender(row("second"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retryOutgoing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(retryOutgoing).toHaveBeenCalledExactlyOnceWith("second"));
  });

  it("renders Not delivered status and working Resend button on user bubbles with deliveryStatus=not_delivered", async () => {
    const resendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("Gateway offline"))
      .mockResolvedValueOnce(undefined);

    render(
      <ChatRowActionsContext.Provider
        value={{
          messageAction: "quote",
          quoteRow: vi.fn(),
          replyToRow: vi.fn(),
          resendMessage,
          activeReply: null,
          clearReply: vi.fn(),
        }}
      >
        <ChatTurn
          role="user"
          content="Interrupted prompt text"
          timestamp={1}
          metadata={{
            deliveryStatus: "not_delivered",
            deliveryReason: "Interrupted before reply",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    expect(screen.getByText("Interrupted prompt text")).toBeTruthy();
    expect(screen.getByText("Interrupted before reply")).toBeTruthy();
    expect(screen.queryByText(/Not delivered/)).toBeNull();

    const resendBtn = screen.getByRole("button", { name: "Resend" });
    fireEvent.click(resendBtn);
    expect(resendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("Gateway offline");
    });
    expect(resendMessage).toHaveBeenCalledTimes(1);
    expect(resendMessage).toHaveBeenCalledWith("Interrupted prompt text");

    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    expect(resendMessage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(resendMessage).toHaveBeenCalledTimes(2);
  });

  it("shows the date and plain refusal wording on an undelivered user bubble from an earlier day", async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const today = new Date();
    const expectedDate = new Intl.DateTimeFormat(undefined, {
      ...(yesterday.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(yesterday);
    const resendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("idempotency key already belongs to a different command request"));

    render(
      <ChatRowActionsContext.Provider
        value={{
          messageAction: "quote",
          quoteRow: vi.fn(),
          replyToRow: vi.fn(),
          resendMessage,
          activeReply: null,
          clearReply: vi.fn(),
        }}
      >
        <ChatTurn
          role="user"
          content="Older failed prompt"
          timestamp={yesterday.getTime()}
          metadata={{
            deliveryStatus: "not_delivered",
            deliveryReason:
              "expectedSessionId/expectedRuntimeId did not become active before the agent startup wait expired",
          }}
        />
      </ChatRowActionsContext.Provider>,
    );

    const status = screen.getByRole("status");
    expect(status.textContent).toContain(expectedDate);
    expect(status.textContent).toContain("The agent did not finish starting up in time.");

    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/agent's session changed/i);
    });
    expect(screen.getByRole("alert").textContent).not.toContain("idempotency key");
  });
});
