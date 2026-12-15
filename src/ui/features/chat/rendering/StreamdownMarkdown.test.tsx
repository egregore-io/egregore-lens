// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./ChatCodeBlock", () => new Promise(() => {}));

import StreamdownMarkdown from "./StreamdownMarkdown";

afterEach(cleanup);

describe("StreamdownMarkdown lazy code block fallback", () => {
  it("renders a <pre><code> fallback for fenced code blocks while ChatCodeBlock is loading", () => {
    const { container } = render(
      <StreamdownMarkdown
        mode="static"
        content={"Inline `token`.\n\n```\n@triage in code\n```\n\n```ts\nconst x = 1;\n```"}
      />,
    );

    const pres = [...container.querySelectorAll("pre")];
    expect(pres).toHaveLength(2);
    expect(pres[0]?.className).toContain("lens-chat-code-block");
    expect(pres[0]?.textContent).toContain("@triage in code");
    expect(pres[1]?.textContent).toContain("const x = 1;");

    const inlineCodes = [...container.querySelectorAll("p code")];
    expect(inlineCodes.map((el) => el.textContent)).toEqual(["token"]);
    expect(inlineCodes[0]?.closest("pre")).toBeNull();
  });
});
