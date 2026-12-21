// @vitest-environment jsdom
// The real chat path, measured: 4,000 settled assistant rows (ChatTurn ->
// AssistantMarkdown -> StreamdownMarkdown, static mode, as a loaded chat
// renders them), with tickets, paths, code, links and URLs in them. Run on
// demand (LENS_PERF=1); the same file runs unchanged on a tree without
// references for the comparison.
import { appendFileSync } from "node:fs";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

afterEach(cleanup);

const ROWS = 4000;

function message(index: number): string {
  return [
    `Row ${index}: picked up T-${(index % 90) + 1}, see /home/operator/Projects/lens/src/file${index}.ts:${index + 1} and https://example.org/issues/T-${index}.`,
    index % 7 === 0 ? "```ts\nconst T = 1; // T-5 stays code\n```" : "Plain prose with `code`, `T-3` and a [link](https://example.com).",
    index % 11 === 0 ? "- T-1 first\n- second, blocked by T-2\n\n> quoted T-4" : "",
    "A longer paragraph of ordinary words ".repeat(index % 5 === 0 ? 40 : 4),
  ].filter(Boolean).join("\n\n");
}

describe.skipIf(!process.env.LENS_PERF)("chat load time, real rows", () => {
  it(`renders ${ROWS} settled assistant rows`, async () => {
    const contents = Array.from({ length: ROWS }, (_, index) => message(index));
    // The renderer module is lazy: load it first, so the timing is the rows, not the import.
    await import("@/ui/features/chat/rendering/StreamdownMarkdown");
    const started = performance.now();
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        <div>
          {contents.map((content, index) => (
            <ChatTurn key={index} role="assistant" content={content} metadata={{ markdownSettled: true }} />
          ))}
        </div>,
      );
    });
    // Rendered Markdown (not the Suspense fallback text) in every row.
    await waitFor(
      () => expect(view!.container.querySelectorAll(".lens-chat-assistant-bounds a.lens-markdown-link").length).toBeGreaterThanOrEqual(ROWS),
      { timeout: 600_000, interval: 50 },
    );
    const elapsed = performance.now() - started;
    const buttons = view!.container.querySelectorAll("button.lens-ref-link").length;
    const line = `[chat-load] ${ROWS} settled rows: ${elapsed.toFixed(0)} ms, ${buttons} reference links`;
    if (process.env.LENS_PERF_OUT) appendFileSync(process.env.LENS_PERF_OUT, `${process.cwd()} ${line}\n`);
    console.info(line);
    expect(view!.container.textContent).toContain(`Row ${ROWS - 1}:`);
  }, 600_000);
});
