// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChannelMessageTurn,
  configureChannelMessageActions,
} from "./channelMessage";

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

  it("shows a wire-shaped hovercard that can open the author session", async () => {
    const events: unknown[] = [];
    const onOpen = (event: Event) => {
      if (event instanceof CustomEvent) events.push(event.detail);
    };
    window.addEventListener("lens:nexus-open-author", onOpen);
    try {
      render(
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={messageMetadata()}
        />,
      );

      // The hovercard rides the HoverCard PRIMITIVE now (Radix opens on
      // non-touch pointer entry, not the old hand-rolled mouseover machine).
      fireEvent.pointerEnter(screen.getByText("harbor"), {
        pointerType: "mouse",
      });
      await waitFor(() =>
        expect(document.querySelector(".nx-hovercard")).toBeTruthy(),
      );
      expect(document.querySelector(".nx-hovercard")?.textContent).toContain(
        "claude-opus-4.8",
      );

      fireEvent.click(screen.getByRole("button", { name: "Open session" }));
      expect(events).toEqual([{ name: "harbor" }]);
    } finally {
      window.removeEventListener("lens:nexus-open-author", onOpen);
    }
  });

  it("renders busy authors as live instead of offline", async () => {
    render(
      <ChannelMessageTurn
        content="deploying"
        role="assistant"
        metadata={messageMetadata({ presence: "busy" })}
      />,
    );

    fireEvent.pointerEnter(screen.getByText("harbor"), {
      pointerType: "mouse",
    });
    await waitFor(() =>
      expect(document.querySelector(".nx-hovercard")).toBeTruthy(),
    );

    const hovercard = document.querySelector(".nx-hovercard");
    expect(hovercard?.textContent).toContain("busy · last seen");
    expect(hovercard?.querySelector(".nx-presence")?.classList).toContain(
      "nx-on",
    );
    expect(hovercard?.querySelector(".nx-presence")?.classList).not.toContain(
      "nx-off",
    );
  });

  it("opens the author session to the side from the thread author hovercard", async () => {
    const events: unknown[] = [];
    const onOpenLane = (event: Event) => {
      if (event instanceof CustomEvent) events.push(event.detail);
    };
    window.addEventListener("lens:nexus-open-lane", onOpenLane);
    try {
      render(
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={messageMetadata()}
        />,
      );

      fireEvent.pointerEnter(screen.getByText("harbor"), {
        pointerType: "mouse",
      });
      await waitFor(() =>
        expect(document.querySelector(".nx-hovercard")).toBeTruthy(),
      );
      expect(screen.queryByRole("button", { name: "Prompt" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Open to the side" }));

      expect(events).toEqual([{ mode: "session", target: "harbor" }]);
    } finally {
      window.removeEventListener("lens:nexus-open-lane", onOpenLane);
    }
  });

  it("opens the author session in a separate pane from side-chat author hovercards", async () => {
    const actions: unknown[] = [];
    const resetActions = configureChannelMessageActions({
      openAuthorToSide(name, placement) {
        actions.push({ name, placement });
      },
    });
    try {
      render(
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={messageMetadata({ surfaceRole: "side" })}
        />,
      );

      fireEvent.pointerEnter(screen.getByText("harbor"), {
        pointerType: "mouse",
      });
      await waitFor(() =>
        expect(document.querySelector(".nx-hovercard")).toBeTruthy(),
      );

      expect(
        screen.queryByRole("button", { name: "Open to the side" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Open in separate pane" }),
      );

      expect(actions).toEqual([{ name: "harbor", placement: "separate-pane" }]);
    } finally {
      resetActions();
    }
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
