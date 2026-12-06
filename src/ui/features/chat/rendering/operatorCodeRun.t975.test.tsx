// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout";
import { localShellOpenInput } from "@/ui/terminal/localShell";
import { closeRegion, createDefaultLayout, createIdFactory, openSurface as openSurfaceOp } from "@/ui/workbench/protocol";
import { ChatTurn } from "../rows/ChatTurn";
import { AssistantMarkdown } from "./xmlRenderers";
import { OperatorChatTranscript, runOperatorCodeBlock } from "./operatorCodeRun";

const { prepare, markStarted, runBlock, openSurface, openDrawer, toast, shellCwd } = vi.hoisted(() => ({
  prepare: vi.fn(),
  markStarted: vi.fn(),
  runBlock: vi.fn(),
  openSurface: vi.fn(),
  openDrawer: vi.fn(),
  toast: vi.fn(),
  shellCwd: { status: "ready" as "ready" | "pending" | "failed", cwd: "/repo", isCurrent: () => true, retry: vi.fn() },
}));
const layout = { openSurface, getState: vi.fn() };
vi.mock("@/stores/workbench/layout/layoutStore", async (load) => ({
  ...await load<typeof import("@/stores/workbench/layout/layoutStore")>(),
  useLayoutPortOptional: () => layout,
}));
vi.mock("@/ui/terminal/useLocalShellCwd", () => ({
  LOCAL_SHELL_CWD_FAILED_REASON: "Could not read the project folder.",
  LOCAL_SHELL_CWD_PENDING_REASON: "Finding the project folder…",
  useOperatorShellCwd: () => shellCwd,
}));
vi.mock("@/ui/scaffolds/shell/openFloatingShell", async (load) => ({
  ...await load<typeof import("@/ui/scaffolds/shell/openFloatingShell")>(),
  markOperatorSessionShellStarted: markStarted,
  openOperatorShellDrawer: openDrawer,
}));
vi.mock("@/stores/toasts", () => ({ toast }));

const FENCE = "```bash\nprintf 'run-once\\n'\n```";
const SESSION_KEY = encodeURIComponent(JSON.stringify(["native", "test-session"]));
const ENDPOINT = `local-session-shell:${SESSION_KEY}`;
const RUN_SCOPE = { frame: "bound-chat-frame", chatId: "bound-chat", sessionKey: SESSION_KEY };

beforeEach(() => {
  shellCwd.status = "ready";
  prepare.mockResolvedValue({ started: true });
  vi.stubGlobal("lensElectron", { terminalPrepareSessionShell: prepare, terminalRunBlock: runBlock });
});

afterEach(() => {
  cleanup();
  setActiveViewSlotLocks({});
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows Run on a settled assistant shell fence without letting synthetic clicks execute", async () => {
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findByRole("button", { name: "Run" });
  expect(run.getAttribute("title")).toBe("Run this command in your session Shell");
  fireEvent.click(run);
  expect(prepare).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(openSurface).not.toHaveBeenCalled();
});

it("does not arm streaming, incomplete, non-shell or raw HTML content", async () => {
  const other = [
    "```python\nprint('not shell')\n```",
    "```\nprintf 'untagged'\n```",
    "<pre><code class=\"language-bash\" data-block=\"true\" data-lens-shell-fence=\"author-value\">raw html</code></pre>",
    "`inline-code`",
    "```bash\nnot closed",
  ].join("\n\n");
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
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
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findByRole("button", { name: "Run" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  expect(run.title).toBe("Finding the project folder…");
});

it("offers a folder retry after a read failure without arming Run", async () => {
  shellCwd.status = "failed";
  render(<OperatorChatTranscript.Provider value={RUN_SCOPE}>
    <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
  </OperatorChatTranscript.Provider>);
  const run = await screen.findByRole<HTMLButtonElement>("button", { name: "Run" });
  expect(run.disabled).toBe(true);
  expect(run.title).toBe("Could not read the project folder.");
  fireEvent.click(screen.getByRole("button", { name: "Retry folder lookup" }));
  expect(shellCwd.retry).toHaveBeenCalledOnce();
  expect(prepare).not.toHaveBeenCalled();
});

it("admits a closed quoted fence in an ordinary settled assistant row", async () => {
  const quoted = FENCE.split("\n").map((line) => `> ${line}`).join("\n");
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={quoted} />
    </OperatorChatTranscript.Provider>,
  );
  expect(await screen.findByRole("button", { name: "Run" })).toBeTruthy();
});

function drawerFixture(seat: "available" | "locked" | "exclusive" | "parked exclusive" = "available") {
  const ids = createIdFactory();
  const initial = createDefaultLayout(ids);
  const opened = openSurfaceOp(initial, localShellOpenInput({
    cwd: "/repo", operatorDrawer: true, sessionKey: SESSION_KEY,
  }), ids);
  let current = seat === "exclusive" || seat === "parked exclusive"
    ? openSurfaceOp(initial, {
        kind: "shell", title: "Coding Shell", regionAffinity: "bottom", regionClaim: "exclusive",
        exit: { kind: "deactivate-view", viewId: "coding" },
      }, ids).state
    : initial;
  if (seat === "parked exclusive") current = closeRegion(current, "bottom");
  if (seat === "locked") setActiveViewSlotLocks({ bottom: { mode: "locked-closed" } });
  const port = { getState: () => current } as LayoutPort;
  openDrawer.mockImplementation(() => {
    current = opened.state;
    return { surfaceId: opened.surfaceId, endpointId: ENDPOINT };
  });
  runBlock.mockResolvedValue({ status: "submitted" });
  return {
    surfaceId: opened.surfaceId,
    hideDrawer() { current = initial; },
    run: (isCurrent = () => true, cwd = "/repo") => runOperatorCodeBlock({
      layout: port, command: "echo exact", language: "bash", cwd, sessionKey: SESSION_KEY,
      doc: document, isCurrent, prepare, run: runBlock,
    }),
  };
}

it.each(["locked", "exclusive", "parked exclusive"] as const)(
  "does not prepare or run when the drawer is %s",
  async (seat) => {
    await drawerFixture(seat).run();
    expect(prepare).not.toHaveBeenCalled();
    expect(markStarted).not.toHaveBeenCalled();
    expect(openDrawer).not.toHaveBeenCalled();
    expect(runBlock).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith({ kind: "error", message: "Could not open this session’s Shell. Check its folder and the bottom drawer." });
  },
);

it("reveals the exact drawer, submits once without confirmation or Enter, and focuses only the drawer terminal", async () => {
  const fixture = drawerFixture();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  render(
    <>
      <textarea aria-label="Chat composer" />
      <div data-region="right-wrap">
        <div data-surface-id={fixture.surfaceId}>
          <div data-lens-terminal-input><textarea aria-label="Wrong terminal" /></div>
        </div>
      </div>
      <div data-region="bottom-wrap">
        <div data-surface-id={fixture.surfaceId}>
          <div data-lens-terminal-input><textarea aria-label="Drawer terminal" /></div>
        </div>
      </div>
    </>,
  );
  screen.getByRole("textbox", { name: "Chat composer" }).focus();
  await fixture.run();
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId: ENDPOINT, cwd: "/repo" });
  expect(markStarted).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { sessionKey: SESSION_KEY });
  expect(openDrawer).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { sessionKey: SESSION_KEY });
  expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(markStarted.mock.invocationCallOrder[0]!);
  expect(openDrawer.mock.invocationCallOrder[0]).toBeLessThan(runBlock.mock.invocationCallOrder[0]!);
  expect(runBlock).toHaveBeenCalledExactlyOnceWith({
    command: "echo exact", language: "bash", endpointId: ENDPOINT,
  });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Drawer terminal" }));
  expect(toast).not.toHaveBeenCalled();
});

it("does not require another input action when the drawer textarea isn't mounted yet", async () => {
  await drawerFixture().run();
  expect(runBlock).toHaveBeenCalledOnce();
  expect(toast).not.toHaveBeenCalled();
});

it("a failed first prepare opens and records nothing; a new Run uses the current project folder", async () => {
  const fixture = drawerFixture();
  prepare.mockRejectedValueOnce(new Error("Missing project folder"));
  await fixture.run(() => true, "/gone");
  expect(markStarted).not.toHaveBeenCalled();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
  await fixture.run(() => true, "/new");
  expect(prepare.mock.calls).toEqual([
    [{ endpointId: ENDPOINT, cwd: "/gone" }],
    [{ endpointId: ENDPOINT, cwd: "/new" }],
  ]);
  expect(markStarted).toHaveBeenCalledOnce();
  expect(runBlock).toHaveBeenCalledOnce();
});

it("the native prepare reply cannot reveal or submit a retired Run", async () => {
  const fixture = drawerFixture();
  let current = true;
  let settle!: (prepared: { started: boolean }) => void;
  prepare.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
  const pending = fixture.run(() => current);
  current = false;
  settle({ started: true });
  await pending;
  expect(markStarted).not.toHaveBeenCalled();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
});

it("does not submit if the just-opened drawer is no longer the active drawer", async () => {
  const fixture = drawerFixture();
  const pending = fixture.run();
  // Let prepare resolve and open the drawer, then hide that drawer before Run.
  await Promise.resolve();
  fixture.hideDrawer();
  await pending;
  expect(runBlock).not.toHaveBeenCalled();
});

it.each([
  ["busy", "Shell is busy. The command did not run."],
  ["unknown", "Could not confirm execution. Check Shell before trying again."],
])("shows an honest result when Shell reports %s", async (status, message) => {
  const fixture = drawerFixture();
  runBlock.mockResolvedValueOnce({ status });
  await fixture.run();
  expect(runBlock).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledExactlyOnceWith({ kind: "error", message });
});
