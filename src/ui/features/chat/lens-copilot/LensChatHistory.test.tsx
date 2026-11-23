import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LensChatHistory } from "./LensChatHistory";
import { createStaticLensCopilotContract } from "./fixtures/staticContract";

describe("LensChatHistory", () => {
  it("renders a static ChatContract without CopilotKit provider context", () => {
    const html = renderToStaticMarkup(
      <LensChatHistory contract={createStaticLensCopilotContract()} />,
    );

    expect(html).toContain("data-lens-copilot");
    expect(html).toContain("hello");
    expect(html).toContain("hi from Lens");
    expect(html).not.toContain("data-copilotkit");
  });

  it("marks each message row with its row id, for quoting a selection", () => {
    const html = renderToStaticMarkup(
      <LensChatHistory contract={createStaticLensCopilotContract()} />,
    );

    expect(html).toContain('data-chat-row-id="u1"');
    expect(html).toContain('data-chat-row-id="a1"');
  });
});
