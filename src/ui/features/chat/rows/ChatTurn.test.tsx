// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";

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

  it("keeps short user prompts on a readable line instead of square-wrapping", () => {
    render(<ChatTurn role="user" content="tell me more please" timestamp={1} />);

    const bubble = document.querySelector(".lens-chat-user-bubble");
    expect(bubble?.className).not.toContain("u-min-w-0");

    const declarations = declarationsFor(".lens-chat-user-bubble");
    expect(declarations.get("inline-size")).toBe("fit-content");
    expect(declarations.get("min-inline-size")).toBe("min(85%, 26ch)");
    expect(declarations.get("max-inline-size")).toBe("min(85%, 42rem)");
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
