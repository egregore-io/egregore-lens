import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { ChatTurn } from "./ChatTurn";

describe("ChatTurn", () => {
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
});
