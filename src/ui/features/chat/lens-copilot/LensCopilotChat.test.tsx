import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LensCopilotChat } from "./LensCopilotChat";
import { createStaticLensCopilotContract } from "./fixtures/staticContract";

describe("LensCopilotChat", () => {
  it("renders a static ChatContract without CopilotKit provider context", () => {
    const html = renderToStaticMarkup(
      <LensCopilotChat contract={createStaticLensCopilotContract()} />,
    );

    expect(html).toContain("data-lens-copilot");
    expect(html).toContain("hello");
    expect(html).toContain("hi from Lens");
    expect(html).not.toContain("data-copilotkit");
  });
});
