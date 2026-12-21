// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatRowActionsContext } from "@/ui/features/chat/quotes/chatReplies";
import { ReferenceScope } from "@/ui/features/references/ReferenceLink";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { ChannelMessageTurn } from "./channelMessage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function messageMetadata(
  options: {
    replies?: Record<string, unknown> | null;
    presence?: string;
    mode?: "thread" | "dm";
    producerMessageId?: string | null;
  } = {},
): Record<string, unknown> {
  return {
    author: {
      id: "s_integrator",
      name: "integrator",
      kind: "agent",
      harness: "claude",
      model: "claude-opus-4.8",
      currentWork: "deploying the route",
      summary: "deploying",
      presence: options.presence ?? "online",
      lastSeen: Date.now(),
      sessionId: "s_integrator",
      sessionChip: "claude · s_integrator",
    },
    nexus: {
      mode: options.mode ?? "thread",
      target: "core-leads",
      messageId: "m_1234",
      producerMessageId: options.producerMessageId === undefined ? "m_1234" : options.producerMessageId,
      replies: options.replies ?? null,
    },
  };
}

describe("ChannelMessageTurn quotes", () => {
  it("draws a post's leading quotes as quote cards above its text", () => {
    const view = render(
      <ChannelMessageTurn
        content={[
          "> Quoting forecaster in #core-leads, 2026-11-23 06:02 UTC, message m_1:",
          "> route is green",
          "",
          "ship it",
        ].join("\n")}
        role="user"
        metadata={messageMetadata()}
      />,
    );
    const card = view.container.querySelector("figure.lens-chat-quote");
    expect(card?.querySelector("figcaption")?.textContent).toContain("forecaster");
    expect(card?.querySelector("blockquote")?.textContent).toBe("route is green");
    expect(view.container.textContent).not.toContain("Quoting forecaster");
    expect(view.container.textContent).toContain("ship it");
  });
});

describe("ChannelMessageTurn social layer", () => {
  it("uses the shared identicon for channel authors", () => {
    render(
      <ChannelMessageTurn
        content="deploying"
        role="assistant"
        metadata={messageMetadata()}
      />,
    );

    expect(screen.getByText("integrator")).toBeTruthy();
    expect(
      document.querySelector(".nx-channel-avatar .nx-identicon"),
    ).toBeTruthy();
  });

  it("an author's face has no hover peek: its name is the tooltip and its click opens the lane", async () => {
    const open = vi.fn(() => true);
    const dispose = registerScopedReferenceKind({
      id: "test.nexus/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === "http://g"
            ? new Map([["integrator", { id: "http://g\na_integrator\ns_1234567890", label: "integrator" }]])
            : null,
        confirm: () => ({ mode: "session", target: "integrator" }),
        peek: () => ({
          type: "agent",
          name: "integrator",
          harness: "claude",
          state: "busy",
          work: "reviewing gateway",
        }),
      },
      open,
    });
    try {
      render(
        <ReferenceScope value={{ gateway: "http://g" }}>
          <ChannelMessageTurn
            content="deploying"
            role="assistant"
            metadata={messageMetadata({ presence: "busy" })}
          />
        </ReferenceScope>,
      );

      const trigger = screen.getByRole("button", { name: "Open integrator’s lane" });
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.querySelector(".lens-agent-peek")).toBeNull();
      expect(document.querySelector(".nx-hovercard")).toBeNull();
      expect(trigger.getAttribute("title")).toBe("integrator");

      fireEvent.click(trigger);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("renders a plain author label without peek when readOnly is true", () => {
    render(
      <ChatRowActionsContext.Provider value={{ messageAction: "reply", replyToRow: vi.fn(), quoteRow: vi.fn(), activeReply: null, clearReply: vi.fn() }}>
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={{ ...messageMetadata(), readOnly: true }}
        />
      </ChatRowActionsContext.Provider>,
    );

    expect(screen.getByText("integrator")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open integrator’s lane" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Quote message" })).toBeNull();
    expect(document.querySelector(".nx-hovercard")).toBeNull();
  });

  it("keeps reactions but offers no Reply or Quote without a composer", () => {
    render(<ChannelMessageTurn content="deploying" role="assistant" metadata={messageMetadata()} />);
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
    expect(document.querySelector(".nxw-react")?.textContent).toContain("1");
    expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Quote message" })).toBeNull();
  });

  it("channels offer Reply only, using the producer ID instead of the renderer key", () => {
    const replyToRow = vi.fn();
    const quoteRow = vi.fn();
    render(
      <ChatRowActionsContext.Provider value={{ messageAction: "reply", replyToRow, quoteRow, activeReply: null, clearReply: vi.fn() }}>
        <div data-chat-row-id="render-key-not-on-wire">
          <ChannelMessageTurn content="deploying" role="assistant"
            metadata={messageMetadata({ replies: { count: 2, repliers: ["caretaker", "lookout"], lastAt: Date.now() } })} />
        </div>
      </ChatRowActionsContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Quote message" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /repl/i })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));
    expect(replyToRow).toHaveBeenCalledExactlyOnceWith("render-key-not-on-wire", {
      messageId: "m_1234", author: "integrator", authorKind: "agent", excerpt: "deploying",
    });
    expect(quoteRow).not.toHaveBeenCalled();
  });

  it.each([false, true])("a DM offers only Quote when settled (streaming: %s)", (streaming) => {
    const quoteRow = vi.fn();
    const replyToRow = vi.fn();
    render(
      <ChatRowActionsContext.Provider value={{ messageAction: "quote", quoteRow, replyToRow, activeReply: null, clearReply: vi.fn() }}>
        <div data-chat-row-id="direct-row">
          <ChannelMessageTurn content="deploying" role="assistant" metadata={messageMetadata({ mode: "dm" })} streaming={streaming} />
        </div>
      </ChatRowActionsContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
    const quote = screen.queryByRole("button", { name: "Quote message" });
    if (streaming) {
      expect(quote).toBeNull();
    } else {
      expect(quote).toBeTruthy();
      fireEvent.click(quote!);
      expect(quoteRow).toHaveBeenCalledExactlyOnceWith("direct-row");
    }
    expect(replyToRow).not.toHaveBeenCalled();
  });

  it.each([null, "m_other"])("cannot reply without a matching producer ID (%s)", (producerMessageId) => {
    render(
      <ChatRowActionsContext.Provider value={{ messageAction: "reply", replyToRow: vi.fn(), quoteRow: vi.fn(), activeReply: null, clearReply: vi.fn() }}>
        <div data-chat-row-id="channel-row">
          <ChannelMessageTurn content="deploying" role="assistant" metadata={messageMetadata({ producerMessageId })} />
        </div>
      </ChatRowActionsContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Quote message" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
  });

  it("copies the raw channel message body from the row action affordance", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    render(
      <ChannelMessageTurn
        content={"- first\n- second"}
        role="assistant"
        metadata={messageMetadata()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("- first\n- second"),
    );
    expect(screen.getByRole("button", { name: "Copied message" })).toBeTruthy();
  });

  it("renders channel message bodies through the shared markdown body styles", async () => {
    render(
      <ChannelMessageTurn
        content={"- first\n- second"}
        role="assistant"
        metadata={messageMetadata()}
      />,
    );

    await waitFor(() =>
      expect(
        document.querySelector(".nxw-markdown.markdown-body ul"),
      ).toBeTruthy(),
    );
    expect(screen.getByText("first")).toBeTruthy();
    expect(screen.getByText("second")).toBeTruthy();
  });

  it("renders Nexus attachment thumbnails from attachment body metadata", async () => {
    const readToolImageThumbnail = vi
      .fn()
      .mockResolvedValue("data:image/jpeg;base64,AAAA");
    window.lensElectron = {
      readToolImageThumbnail,
    } as unknown as typeof window.lensElectron;

    render(
      <ChannelMessageTurn
        content={[
          "please inspect",
          "",
          "Attachments:",
          "- wire.png: /home/localuser/Pictures/wire.png",
          "  thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
        ].join("\n")}
        role="assistant"
        metadata={messageMetadata()}
      />,
    );

    await waitFor(() => {
      expect(readToolImageThumbnail).toHaveBeenCalledWith(
        "/tmp/lens-image-attachments/wire-thumb.jpg",
      );
    });
    const thumb = await screen.findByAltText("wire.png");
    expect(thumb.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
    expect(screen.queryByText("Attachments:")).toBeNull();
    expect(
      screen.queryByText("- wire.png: /home/localuser/Pictures/wire.png"),
    ).toBeNull();
    expect(
      screen.queryByText(
        "thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
      ),
    ).toBeNull();
    expect(screen.getByText("please inspect")).toBeTruthy();
  });

  it("keeps an attachment affordance when thumbnail loading fails", async () => {
    const readToolImageThumbnail = vi
      .fn()
      .mockRejectedValue(new Error("missing thumbnail"));
    window.lensElectron = {
      readToolImageThumbnail,
    } as unknown as typeof window.lensElectron;

    render(
      <ChannelMessageTurn
        content={[
          "please inspect",
          "",
          "Attachments:",
          "- wire.png: /home/localuser/Pictures/wire.png",
          "  thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
        ].join("\n")}
        role="assistant"
        metadata={messageMetadata()}
      />,
    );

    await waitFor(() => {
      expect(readToolImageThumbnail).toHaveBeenCalledWith(
        "/tmp/lens-image-attachments/wire-thumb.jpg",
      );
    });
    expect(screen.queryByText("Attachments:")).toBeNull();
    expect(screen.getByRole("link", { name: /wire\.png/u })).toBeTruthy();
  });

  it("renders reply indicators only when row metadata carries real replies", () => {
    render(
      <ChannelMessageTurn
        content="deploying"
        role="assistant"
        metadata={messageMetadata({
          replies: {
            count: 2,
            repliers: ["caretaker", "lookout"],
            lastAt: Date.now(),
          },
        })}
      />,
    );

    expect(screen.getByText("2 replies")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /repl/i })).toBeNull();
    expect(
      document.querySelectorAll(".nxw-replies-av .nx-identicon"),
    ).toHaveLength(2);
  });
});
