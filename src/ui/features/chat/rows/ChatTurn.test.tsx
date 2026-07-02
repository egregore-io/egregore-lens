import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { ChatTurn } from "./ChatTurn";

describe("ChatTurn", () => {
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
