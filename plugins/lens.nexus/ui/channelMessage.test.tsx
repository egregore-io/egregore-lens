// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    surfaceRole?: "main" | "side";
    presence?: string;
  } = {},
): Record<string, unknown> {
  return {
    author: {
      id: "s_harbor",
      name: "harbor",
      kind: "agent",
      harness: "claude",
      model: "claude-opus-4.8",
      currentWork: "deploying the route",
      summary: "deploying",
      presence: options.presence ?? "online",
      lastSeen: Date.now(),
      sessionId: "s_harbor",
      sessionChip: "claude · s_harbor",
    },
    nexus: {
      mode: "thread",
      target: "core-leads",
      messageId: "m_1234",
      replies: options.replies ?? null,
      surfaceRole: options.surfaceRole ?? "main",
    },
  };
}

describe("ChannelMessageTurn quotes", () => {
  it("draws a post's leading quotes as quote cards above its text", () => {
    const view = render(
      <ChannelMessageTurn
        content={[
          "> Quoting faye in #core-leads, 2026-11-23 06:02 UTC, message m_1:",
          "> route is green",
          "",
          "ship it",
        ].join("\n")}
        role="user"
        metadata={messageMetadata()}
      />,
    );
    const card = view.container.querySelector("figure.lens-chat-quote");
    expect(card?.querySelector("figcaption")?.textContent).toContain("faye");
    expect(card?.querySelector("blockquote")?.textContent).toBe("route is green");
    expect(view.container.textContent).not.toContain("Quoting faye");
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

    expect(screen.getByText("harbor")).toBeTruthy();
    expect(
      document.querySelector(".nx-channel-avatar .nx-identicon"),
    ).toBeTruthy();
  });

  it("uses the shared agent peek card on author hover and retires the legacy hovercard", async () => {
    const open = vi.fn(() => true);
    const dispose = registerScopedReferenceKind({
      id: "test.nexus/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === "http://g"
            ? new Map([["harbor", { id: "http://g\na_harbor\ns_1234567890", label: "harbor" }]])
            : null,
        confirm: () => ({ mode: "session", target: "harbor" }),
        peek: () => ({
          type: "agent",
          name: "harbor",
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

      const trigger = screen.getByRole("button", { name: "Open harbor’s lane" });
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });

      const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
      await waitFor(() => expect(dialog.querySelector(".lens-agent-peek")).toBeTruthy());
      expect(dialog.textContent).toContain("harbor");
      const harnessIcon = dialog.querySelector(".lens-peek-harness");
      expect(harnessIcon?.getAttribute("aria-label")).toBe("Claude Code");
      expect(harnessIcon?.querySelector("svg")).not.toBeNull();
      expect(dialog.textContent).not.toContain("Claude Code");
      expect(dialog.textContent).toContain("Working");
      expect(dialog.textContent).toContain("reviewing gateway");
      expect(document.querySelector(".nx-hovercard")).toBeNull();
      expect(screen.queryByRole("button", { name: "Open in separate pane" })).toBeNull();

      fireEvent.click(trigger);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("renders a plain author label without peek when readOnly is true", () => {
    render(
      <ChannelMessageTurn
        content="deploying"
        role="assistant"
        metadata={{ ...messageMetadata(), readOnly: true }}
      />,
    );

    expect(screen.getByText("harbor")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open harbor’s lane" })).toBeNull();
    expect(document.querySelector(".nx-hovercard")).toBeNull();
  });

  it("reveals message actions, toggles a reaction pill, and emits reply intent", () => {
    const events: unknown[] = [];
    const onReply = (event: Event) => {
      if (event instanceof CustomEvent) events.push(event.detail);
    };
    window.addEventListener("lens:nexus-reply", onReply);
    try {
      render(
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={messageMetadata()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
      expect(document.querySelector(".nxw-react")?.textContent).toContain("1");

      fireEvent.click(screen.getByRole("button", { name: "Reply in thread" }));
      expect(events).toEqual([
        {
          messageId: "m_1234",
          author: "harbor",
          mode: "thread",
          target: "core-leads",
        },
      ]);
    } finally {
      window.removeEventListener("lens:nexus-reply", onReply);
    }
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
          "- wire.png: /home/developer/Pictures/wire.png",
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
      screen.queryByText("- wire.png: /home/developer/Pictures/wire.png"),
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
          "- wire.png: /home/developer/Pictures/wire.png",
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
            repliers: ["cara", "liv"],
            lastAt: Date.now(),
          },
        })}
      />,
    );

    expect(screen.getByText("2 replies")).toBeTruthy();
    expect(
      document.querySelectorAll(".nxw-replies-av .nx-identicon"),
    ).toHaveLength(2);
  });
});
