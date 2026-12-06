// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout";
import { localShellOpenInput } from "@/ui/terminal/localShell";
import { closeRegion, createDefaultLayout, createIdFactory, openSurface as openSurfaceOp } from "@/ui/workbench/protocol";
import { ChatTurn } from "../rows/ChatTurn";
import { AssistantMarkdown } from "./xmlRenderers";
import {
  detectLensSelfStopCommand,
  OperatorChatTranscript,
  runOperatorCodeBlock,
  stripBangShellPrefix,
} from "./operatorCodeRun";
import type { TerminalShellPreparation } from "@/types/electron";

const { prepare, finishPreparation, markStarted, runBlock, attach, openSurface, openDrawer, toast, shellCwd } = vi.hoisted(() => ({
  prepare: vi.fn(),
  finishPreparation: vi.fn(),
  markStarted: vi.fn(),
  runBlock: vi.fn(),
  attach: vi.fn(),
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
vi.mock("@/ui/terminal/terminalSessionRegistry", async (load) => ({
  ...await load<typeof import("@/ui/terminal/terminalSessionRegistry")>(),
  operatorShellAttachmentId: attach,
}));

const FENCE = "```bash\nprintf 'run-once\\n'\n```";
const SESSION_KEY = encodeURIComponent(JSON.stringify(["native", "test-session"]));
const ENDPOINT = `local-session-shell:${SESSION_KEY}`;
const RUN_SCOPE = { frame: "bound-chat-frame", chatId: "bound-chat", sessionKey: SESSION_KEY };

beforeEach(() => {
  shellCwd.status = "ready";
  prepare.mockResolvedValue({ started: true, preparationId: "fresh-preparation" });
  finishPreparation.mockResolvedValue(true);
  attach.mockReturnValue("exact-drawer-attach");
  vi.stubGlobal("lensElectron", {
    terminalPrepareSessionShell: prepare, terminalFinishSessionShell: finishPreparation, terminalRunBlock: runBlock,
  });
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

it("offers warm-only Run while the project folder is unsettled", async () => {
  shellCwd.status = "pending";
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findByRole("button", { name: "Run" }) as HTMLButtonElement;
  expect(run.disabled).toBe(false);
  expect(run.title).toContain("existing Shell");
});

it("offers a folder retry after a read failure without granting startup", async () => {
  shellCwd.status = "failed";
  render(<OperatorChatTranscript.Provider value={RUN_SCOPE}>
    <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
  </OperatorChatTranscript.Provider>);
  const run = await screen.findByRole<HTMLButtonElement>("button", { name: "Run" });
  expect(run.disabled).toBe(false);
  expect(run.title).toContain("starting one requires a verified folder");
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
  const focus = { handoff: vi.fn(), cancel: vi.fn() };
  return {
    focus,
    surfaceId: opened.surfaceId,
    hideDrawer() { current = initial; },
    run: (isCurrent = () => true, cwd: string | null = "/repo", onNeedsFolder?: () => void) => runOperatorCodeBlock({
      layout: port, command: "echo exact", language: "bash", cwd: cwd ?? undefined, sessionKey: SESSION_KEY,
      focus, isCurrent, prepare, finish: finishPreparation, run: runBlock, onNeedsFolder,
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

it("accepts and reveals the exact drawer, transfers its focus intent, and submits once without confirmation or Enter", async () => {
  const fixture = drawerFixture();
  await fixture.run();
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId: ENDPOINT, cwd: "/repo" });
  expect(markStarted).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { sessionKey: SESSION_KEY });
  expect(finishPreparation).toHaveBeenCalledExactlyOnceWith({
    endpointId: ENDPOINT, preparationId: "fresh-preparation", accept: true,
  });
  expect(openDrawer).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { sessionKey: SESSION_KEY });
  expect(finishPreparation.mock.invocationCallOrder[0]).toBeLessThan(markStarted.mock.invocationCallOrder[0]!);
  expect(openDrawer.mock.invocationCallOrder[0]).toBeLessThan(runBlock.mock.invocationCallOrder[0]!);
  expect(runBlock).toHaveBeenCalledExactlyOnceWith({
    command: "echo exact", language: "bash", endpointId: ENDPOINT, attachId: "exact-drawer-attach",
  });
  expect(fixture.focus.handoff).toHaveBeenCalledExactlyOnceWith(
    { endpointId: ENDPOINT, surfaceId: fixture.surfaceId }, expect.any(Function),
  );
  expect(fixture.focus.cancel).not.toHaveBeenCalled();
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
  let settle!: (prepared: TerminalShellPreparation) => void;
  prepare.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
  const pending = fixture.run(() => current);
  current = false;
  settle({ started: true, preparationId: "retired-preparation" });
  await pending;
  expect(markStarted).not.toHaveBeenCalled();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
  expect(finishPreparation).toHaveBeenCalledExactlyOnceWith({
    endpointId: ENDPOINT, preparationId: "retired-preparation", accept: false,
  });
  expect(fixture.focus.cancel).toHaveBeenCalledOnce();
});

it("does not submit if the just-opened drawer is no longer the active drawer", async () => {
  const fixture = drawerFixture();
  prepare.mockResolvedValueOnce({ started: false });
  const pending = fixture.run();
  // Let prepare resolve and open the drawer, then hide that drawer before Run.
  await Promise.resolve();
  fixture.hideDrawer();
  await pending;
  expect(runBlock).not.toHaveBeenCalled();
});

it.each(["closed", "switched", "replaced"] as const)(
  "a starting Run cannot follow a %s drawer into an eventual prompt",
  async (kind) => {
    const fixture = drawerFixture();
    let current = true;
    let finish!: (status: { status: "starting" }) => void;
    const submitted: string[] = [];
    runBlock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockImplementation(async () => {
      submitted.push("should never run");
      return { status: "submitted" };
    });
    const pending = fixture.run(() => current);
    await vi.waitFor(() => expect(runBlock).toHaveBeenCalledOnce());
    if (kind === "closed") fixture.hideDrawer();
    if (kind === "switched") current = false;
    if (kind === "replaced") attach.mockReturnValue("replacement-drawer-attach");
    finish({ status: "starting" });
    await pending;
    expect(submitted).toEqual([]);
    expect(runBlock).toHaveBeenCalledOnce();
  },
);

it("retries starting only on the same still-mounted view", async () => {
  const fixture = drawerFixture();
  runBlock.mockResolvedValueOnce({ status: "starting" });
  await fixture.run();
  expect(runBlock).toHaveBeenCalledTimes(2);
  expect(runBlock.mock.calls[1]).toEqual(runBlock.mock.calls[0]);
});

it("a missing-folder preparation never opens cold, but a running PTY needs no folder proof", async () => {
  const fixture = drawerFixture();
  const onNeedsFolder = vi.fn();
  prepare.mockResolvedValueOnce({ needsFolder: true });
  await fixture.run(undefined, null, onNeedsFolder);
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId: ENDPOINT });
  expect(onNeedsFolder).toHaveBeenCalledOnce();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();

  prepare.mockResolvedValueOnce({ started: false });
  await fixture.run(undefined, null, onNeedsFolder);
  expect(prepare.mock.calls[1]).toEqual([{ endpointId: ENDPOINT }]);
  expect(openDrawer).toHaveBeenCalledOnce();
  expect(runBlock).toHaveBeenCalledOnce();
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

it("T-1079: surfaces the real Electron IPC refusal message instead of Delivery unknown", async () => {
  const fixture = drawerFixture();
  runBlock.mockRejectedValueOnce(
    new Error("Error invoking remote method 'lens:terminal-run-block': TerminalAccessError: Run requires a managed Zsh Shell drawer."),
  );
  await fixture.run();
  expect(runBlock).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledExactlyOnceWith({
    kind: "error",
    message: "Run requires a managed Zsh Shell drawer.",
  });
});

it("T-1079: strips leading '! ' per line before running and accepts 277-char and ~10 KB (>16 line) blocks", async () => {
  const longLine = "echo " + "a".repeat(272);
  expect(longLine.length).toBe(277);
  expect(stripBangShellPrefix(`! ${longLine}\n\n! echo second`)).toBe(`${longLine}\n\necho second`);

  const ids = createIdFactory();
  const initial = createDefaultLayout(ids);
  const opened = openSurfaceOp(initial, localShellOpenInput({
    cwd: "/repo", operatorDrawer: true, sessionKey: SESSION_KEY,
  }), ids);
  let current = initial;
  const port = { getState: () => current } as LayoutPort;
  openDrawer.mockImplementation(() => {
    current = opened.state;
    return { surfaceId: opened.surfaceId, endpointId: ENDPOINT };
  });
  runBlock.mockResolvedValue({ status: "submitted" });
  const focus = { handoff: vi.fn(), cancel: vi.fn() };

  // 1) 277-char one-line command with leading '! '
  await runOperatorCodeBlock({
    layout: port,
    command: `! ${longLine}`,
    language: "sh",
    cwd: "/repo",
    sessionKey: SESSION_KEY,
    focus,
    isCurrent: () => true,
    prepare,
    finish: finishPreparation,
    run: runBlock,
  });
  expect(runBlock).toHaveBeenCalledWith({
    command: longLine,
    language: "sh",
    endpointId: ENDPOINT,
    attachId: "exact-drawer-attach",
  });

  // 2) ~10 KB multi-line (> 16 lines) block
  const largeBlock = Array.from({ length: 80 }, (_, idx) => `! echo "row-${idx}-${"k".repeat(120)}"`).join("\n");
  const expectedLarge = stripBangShellPrefix(largeBlock);
  expect(expectedLarge.length).toBeGreaterThan(10_000);
  await runOperatorCodeBlock({
    layout: port,
    command: largeBlock,
    language: "bash",
    cwd: "/repo",
    sessionKey: SESSION_KEY,
    focus,
    isCurrent: () => true,
    prepare,
    finish: finishPreparation,
    run: runBlock,
  });
  expect(runBlock).toHaveBeenLastCalledWith({
    command: expectedLarge,
    language: "bash",
    endpointId: ENDPOINT,
    attachId: "exact-drawer-attach",
  });
});

it("T-1079: gives Run to an untagged fence whose non-empty lines all start with '! ', but not mixed untagged fences", async () => {
  const bangFence = "```\n! git status\n\n! ls -la\n```";
  const mixedFence = "```\n! git status\necho no-bang\n```";
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={`${bangFence}\n\n${mixedFence}`} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const runButtons = await screen.findAllByRole("button", { name: "Run" });
  expect(runButtons).toHaveLength(1);
});

it("T-1079: detects Lens self-stop commands and warns before running", () => {
  expect(detectLensSelfStopCommand("systemctl --user restart lens-projects-run.service")).toBeTruthy();
  expect(detectLensSelfStopCommand("! systemctl --user stop lens-projects-run")).toBeTruthy();
  expect(detectLensSelfStopCommand("pkill -f electron")).toBeTruthy();
  expect(detectLensSelfStopCommand("# systemctl --user stop lens-projects-run\necho safe")).toBeNull();
  expect(detectLensSelfStopCommand("git status")).toBeNull();
});
