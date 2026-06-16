import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolCallChip } from "@/lib/types";
import { createLensRenderRegistry } from "./LensRenderRegistry";

const call: ToolCallChip = {
  id: "tc1",
  kind: "tool_call",
  name: "shell",
  params: { command: "pwd" },
  status: "done",
  result: "/repo",
  timestamp: 1,
};

describe("LensRenderRegistry", () => {
  it("uses exact tool renderer before fallback", () => {
    const registry = createLensRenderRegistry({
      toolRenderers: {
        shell: ({ call }) => <span>shell:{String(call.result)}</span>,
      },
    });

    const html = renderToStaticMarkup(<>{registry.renderToolCall(call)}</>);

    expect(html).toContain("shell:/repo");
  });

  it("uses a safe fallback for unknown tools", () => {
    const registry = createLensRenderRegistry();

    const html = renderToStaticMarkup(<>{registry.renderToolCall(call)}</>);

    expect(html).toContain("shell");
    expect(html).toContain("done");
  });
});
