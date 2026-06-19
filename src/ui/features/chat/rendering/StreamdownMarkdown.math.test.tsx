import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import StreamdownMarkdown from "./StreamdownMarkdown";
import { katexMathPlugin } from "./katexMathPlugin";

describe("StreamdownMarkdown + katexMathPlugin", () => {
  it("renders KaTeX markup for inline math via streamdown's math plugin", () => {
    const html = renderToStaticMarkup(
      <StreamdownMarkdown
        content={"Euler: $e^{i\\pi}+1=0$"}
        plugins={{ math: katexMathPlugin }}
      />,
    );
    // rehype-katex emits a <span class="katex"> wrapper around rendered math.
    expect(html).toContain("katex");
  });

  it("does NOT render math when the plugin is absent (plain markdown)", () => {
    const html = renderToStaticMarkup(
      <StreamdownMarkdown content={"Euler: $e^{i\\pi}+1=0$"} />,
    );
    expect(html).not.toContain('class="katex"');
  });
});
