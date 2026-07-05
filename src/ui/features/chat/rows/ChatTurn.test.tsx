// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";

describe("ChatTurn", () => {
  afterEach(() => {
    cleanup();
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
    const readImageDataUrl = vi.fn().mockResolvedValue("data:image/png;base64,abc123");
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
    expect((await screen.findByAltText("diagram.png")).getAttribute("src")).toBe(
      "data:image/png;base64,abc123",
    );
  });
});
