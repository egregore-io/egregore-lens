// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTurn } from "../rows/ChatTurn";
import { AssistantMarkdown } from "./xmlRenderers";
import { OperatorChatTranscript } from "./operatorCodeRun";

const { approve, start, openSurface, shellCwd } = vi.hoisted(() => ({
  approve: vi.fn(),
  start: vi.fn(),
  openSurface: vi.fn(),
  shellCwd: { status: "ready" as "ready" | "pending", cwd: "/repo" },
}));
const layout = { openSurface };
vi.mock("@/stores/workbench/layout/layoutStore", async (load) => ({
  ...await load<typeof import("@/stores/workbench/layout/layoutStore")>(),
  useLayoutPortOptional: () => layout,
}));
vi.mock("@/ui/terminal/useLocalShellCwd", () => ({
  LOCAL_SHELL_CWD_PENDING_REASON: "Finding the project folder…",
  useLocalShellCwdFor: () => shellCwd,
}));

const FENCE = "```bash\nprintf 'run-once\\n'\n```";

beforeEach(() => {
  shellCwd.status = "ready";
  vi.stubGlobal("lensElectron", { terminalApproveRun: approve, terminalStartRun: start });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("shows Run on the settled assistant shell fence, but a synthetic click cannot request approval", async () => {
  render(
    <OperatorChatTranscript.Provider value="bound-chat">
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findByRole("button", { name: "Run" });
  expect(run.getAttribute("title")).toBe("Run in your own terminal…");
  fireEvent.click(run);
  expect(approve).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(openSurface).not.toHaveBeenCalled();
});

it("does not arm streaming, incomplete, non-shell or raw HTML content", async () => {
  const other = [
    "```python\nprint('not shell')\n```",
    "<pre><code class=\"language-bash\" data-block=\"true\" data-lens-shell-fence=\"author-value\">raw html</code></pre>",
    "`inline-code`",
    "```bash\nnot closed",
  ].join("\n\n");
  render(
    <OperatorChatTranscript.Provider value="bound-chat">
      <ChatTurn role="assistant" content={FENCE} streaming />
      <ChatTurn role="assistant" content={other} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  await screen.findByText("not closed");
  expect(screen.getAllByRole("button", { name: "Copy" }).length).toBeGreaterThan(1);
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
});

it("plain Markdown and assistant rendering outside the chat transcript do not expose Run", async () => {
  render(<>
    <AssistantMarkdown content={FENCE} />
    <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
  </>);
  await screen.findAllByRole("button", { name: "Copy" });
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
});

it("won't arm Run while the project folder is unsettled", async () => {
  shellCwd.status = "pending";
  render(
    <OperatorChatTranscript.Provider value="bound-chat">
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findByRole("button", { name: "Run" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  expect(run.title).toBe("Finding the project folder…");
});

it("admits a closed quoted fence in an ordinary settled assistant row", async () => {
  const quoted = FENCE.split("\n").map((line) => `> ${line}`).join("\n");
  render(
    <OperatorChatTranscript.Provider value="bound-chat">
      <ChatTurn role="assistant" content={quoted} />
    </OperatorChatTranscript.Provider>,
  );
  expect(await screen.findByRole("button", { name: "Run" })).toBeTruthy();
});
