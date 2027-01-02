// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout";
import { sessionShellOpenInput } from "@/ui/terminal/localShell";
import { createDefaultLayout, createIdFactory, openTab as openTabOp, replaceRegionSurface } from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { ChatTurn } from "../rows/ChatTurn";
import { AssistantMarkdown } from "./xmlRenderers";
import {
  detectLensSelfStopCommand,
  OperatorChatTranscript,
  runOperatorCodeBlock,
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
const layout = { openSurface, openTab: vi.fn(), getState: vi.fn(), focusSurface: vi.fn(), closeSurface: vi.fn() };
vi.mock("@/stores/workbench/layout/layoutStore", async (load) => ({
  ...await load<typeof import("@/stores/workbench/layout/layoutStore")>(),
  useLayoutPortOptional: () => layout,
}));
vi.mock("@/ui/terminal/useLocalShellCwd", () => ({
  LOCAL_SHELL_CWD_FAILED_REASON: "Could not read the project folder.",
  LOCAL_SHELL_CWD_PENDING_REASON: "Finding the project folder…",
  useOperatorShellCwd: () => shellCwd,
}));
// story 3: the session Shell opens as a tab (openSessionShellTab), not a drawer.
vi.mock("@/ui/terminal/shellTabs", async (load) => ({
  ...await load<typeof import("@/ui/terminal/shellTabs")>(),
  markOperatorSessionShellStarted: markStarted,
  openSessionShellTab: openDrawer,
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

it("takes Run away and gives it back without building the message again", async () => {
  const at = (scope: typeof RUN_SCOPE | null) => (
    <OperatorChatTranscript.Provider value={scope}>
      <ChatTurn role="assistant" content={`Before the command.\n\n${FENCE}`} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>
  );
  const view = render(at(RUN_SCOPE));
  await screen.findByRole("button", { name: "Run" });
  const words = screen.getByText("Before the command.");
  view.rerender(at(null));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText("Before the command.")).toBe(words);
  view.rerender(at({ ...RUN_SCOPE }));
  expect(await screen.findByRole("button", { name: "Run" })).toBeTruthy();
  expect(screen.getByText("Before the command.")).toBe(words);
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
  await screen.findByText(
    (_, el) => el?.classList.contains("lens-chat-code-linebody") === true && el.textContent?.trim() === "not closed",
  );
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

it("keeps Copy and offers no Run where Lens cannot start a shell", async () => {
  Object.assign(window.lensElectron!, { localShells: false });
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={FENCE} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  expect(await screen.findByRole("button", { name: "Copy" })).toBeTruthy();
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

// The session's Shell tab, opened in the work area's bottom split as the real open does.
function drawerFixture(seat: "available" | "takeover" = "available") {
  const ids = createIdFactory();
  const initial = createDefaultLayout(ids);
  const opened = openTabOp(initial, sessionShellOpenInput(SESSION_KEY, "Shell"), ids);
  const current0 = seat === "takeover"
    ? replaceRegionSurface(initial, "main", {
        kind: "extension", extensionId: "lens.other", extensionSurfaceId: "takeover",
        surfaceId: "extension:lens.other:takeover:main", title: "Takeover", regionAffinity: "main",
        regionClaim: "exclusive", navProvenance: EXEMPT_PANE_TAB_OPEN,
        exit: { kind: "close-surface", surfaceId: "extension:lens.other:takeover:main" },
      }, ids).state
    : initial;
  let current = current0;
  const port = { getState: () => current, openTab: vi.fn() } as unknown as LayoutPort;
  openDrawer.mockImplementation(() => {
    current = opened.state;
    return { surfaceId: opened.surfaceId, endpointId: ENDPOINT };
  });
  runBlock.mockResolvedValue({ status: "submitted" });
  const focus = { handoff: vi.fn(), cancel: vi.fn() };
  return {
    focus,
    surfaceId: opened.surfaceId,
    hideShellTab() { current = initial; },
    run: (isCurrent = () => true, cwd: string | null = "/repo", onNeedsFolder?: () => void) => runOperatorCodeBlock({
      layout: port, command: "echo exact", language: "bash", cwd: cwd ?? undefined, sessionKey: SESSION_KEY,
      focus, isCurrent, prepare, finish: finishPreparation, run: runBlock, onNeedsFolder,
    }),
  };
}

// story 3: replaces "does not prepare or run when the drawer is locked / exclusive /
// parked exclusive". The drawer is retired; a Shell tab opens in the work area, which only a
// takeover holding it refuses (Coding Mode's bottom Shell and slot locks no longer apply).
it("does not prepare or run when a takeover holds the work area", async () => {
  await drawerFixture("takeover").run();
  expect(prepare).not.toHaveBeenCalled();
  expect(markStarted).not.toHaveBeenCalled();
  expect(openDrawer).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith({ kind: "error", message: "Could not open this session’s Shell. Check its folder." });
});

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

it("does not submit if the just-opened Shell tab is no longer the shown, focused tab", async () => {
  const fixture = drawerFixture();
  prepare.mockResolvedValueOnce({ started: false });
  const pending = fixture.run();
  // Let prepare resolve and open the drawer, then hide that drawer before Run.
  await Promise.resolve();
  fixture.hideShellTab();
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
    if (kind === "closed") fixture.hideShellTab();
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

it("surfaces the real Electron IPC refusal message instead of Delivery unknown", async () => {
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

function trustedClick(element: HTMLElement) {
  const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps$"));
  if (!propsKey) throw new Error("React props key not found on element");
  const props = (element as unknown as Record<string, { onClick?: (e: unknown) => void }>)[propsKey];
  act(() => {
    props?.onClick?.({
      currentTarget: element,
      target: element,
      stopPropagation() {},
      preventDefault() {},
      nativeEvent: { isTrusted: true },
    });
  });
}

function renderedChatFixture() {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const chatFrame = base.activeSurfaceId ?? Object.keys(base.surfaces)[0]!;
  const openedDrawer = openTabOp(base, sessionShellOpenInput(SESSION_KEY, "Shell"), ids);
  let current = base;
  layout.getState.mockImplementation(() => current);
  layout.focusSurface.mockImplementation((surfaceId: string) => {
    current = { ...current, activeSurfaceId: surfaceId };
  });
  openDrawer.mockImplementation(() => {
    current = openedDrawer.state;
    return { surfaceId: openedDrawer.surfaceId, endpointId: ENDPOINT };
  });
  runBlock.mockResolvedValue({ status: "submitted" });
  return {
    chatFrame,
    scope: (extra: Partial<typeof RUN_SCOPE & { sourceKey?: string; sourceKeyNow?: () => string | undefined }> = {}) => ({
      frame: chatFrame,
      chatId: "bound-chat",
      sessionKey: SESSION_KEY,
      ...extra,
    }),
  };
}

it("full rendered Run path strips '! ' exactly once so '!! false' preserves native shell negation '! false', while Copy/display keep authored bytes", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  const cases: Array<{ label: string; fence: string; expectedCommand: string; expectedLanguage: string; expectedCopy: string }> = [
    {
      label: "tagged double-bang negation",
      fence: "```sh\n! ! false\n```",
      expectedCommand: "! false",
      expectedLanguage: "sh",
      expectedCopy: "! ! false",
    },
    {
      label: "untagged double-bang negation",
      fence: "```\n! ! grep -q needle file.txt\n```",
      expectedCommand: "! grep -q needle file.txt",
      expectedLanguage: "shell",
      expectedCopy: "! ! grep -q needle file.txt",
    },
    {
      label: "ordinary prefixed single line",
      fence: "```bash\n! echo hi\n```",
      expectedCommand: "echo hi",
      expectedLanguage: "bash",
      expectedCopy: "! echo hi",
    },
    {
      label: "unprefixed tagged",
      fence: "```bash\necho plain\n```",
      expectedCommand: "echo plain",
      expectedLanguage: "bash",
      expectedCopy: "echo plain",
    },
    {
      label: "multi-line prefixed with blank line",
      fence: "```\n! echo one\n\n! echo two\n```",
      expectedCommand: "echo one\n\necho two",
      expectedLanguage: "shell",
      expectedCopy: "! echo one\n\n! echo two",
    },
    {
      label: "277-char single line with leading '! '",
      fence: "```sh\n! " + ("echo " + "a".repeat(272)) + "\n```",
      expectedCommand: "echo " + "a".repeat(272),
      expectedLanguage: "sh",
      expectedCopy: "! " + ("echo " + "a".repeat(272)),
    },
    {
      label: "~10 KB (>16 lines) multi-line block",
      fence: "```bash\n" + Array.from({ length: 80 }, (_, i) => `! echo "row-${i}-${"k".repeat(120)}"`).join("\n") + "\n```",
      expectedCommand: Array.from({ length: 80 }, (_, i) => `echo "row-${i}-${"k".repeat(120)}"`).join("\n"),
      expectedLanguage: "bash",
      expectedCopy: Array.from({ length: 80 }, (_, i) => `! echo "row-${i}-${"k".repeat(120)}"`).join("\n"),
    },
  ];

  for (const item of cases) {
    runBlock.mockClear();
    writeText.mockClear();
    const iterEnv = renderedChatFixture();
    const { unmount } = render(
      <OperatorChatTranscript.Provider value={iterEnv.scope()}>
        <ChatTurn role="assistant" content={item.fence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    const runBtn = await screen.findByRole("button", { name: "Run" });
    // Copy and displayed text keep authored bytes untouched.
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(item.expectedCopy));

    trustedClick(runBtn);
    await vi.waitFor(() => expect(runBlock).toHaveBeenCalledTimes(1));
    expect(runBlock, item.label).toHaveBeenCalledExactlyOnceWith({
      command: item.expectedCommand,
      language: item.expectedLanguage,
      endpointId: ENDPOINT,
      attachId: "exact-drawer-attach",
    });
    unmount();
  }
});

it("gives Run to an untagged fence whose non-empty lines all start with '! ', but not mixed untagged fences", async () => {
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

it("gives Run to an untagged fence of commands, but not to one that holds anything else", async () => {
  const commands = "```\n# look first\ncd ~ && bash ./install.sh \\\n  --with-tray\nFORCE=1 npm test\n```";
  const others = [
    "```\ngit status\nOn branch main\n```",
    "```\nexport const value = 1;\n```",
    "```\n./build.sh\n./install.sh\n```",
    "```\nnpm error code ENOENT\nnpm error syscall open\n```",
    "```\nnpm ERR! missing script: start\n```",
    "```\n./README.md\n```",
    "```\n./src/ui\n```",
    "```text\ngit status\n```",
  ];
  render(
    <OperatorChatTranscript.Provider value={RUN_SCOPE}>
      <ChatTurn role="assistant" content={[commands, ...others].join("\n\n")} metadata={{ markdownSettled: true }} />
    </OperatorChatTranscript.Provider>,
  );
  const run = await screen.findAllByRole("button", { name: "Run" });
  expect(run).toHaveLength(1);
  expect(run[0]!.closest(".lens-chat-code")?.textContent).toContain("--with-tray");
});

it("self-stop warning requires trusted confirmation, survives held prepare across rerender (cold & warm), and cancels on Cancel/untrusted/unmount/source-change", async () => {
  expect(detectLensSelfStopCommand("systemctl --user restart lens-projects-run.service")).toBeTruthy();
  expect(detectLensSelfStopCommand("! systemctl --user stop lens-projects-run")).toBeTruthy();
  expect(detectLensSelfStopCommand("pkill -f electron")).toBeTruthy();
  expect(detectLensSelfStopCommand("# systemctl --user stop lens-projects-run\necho safe")).toBeNull();
  expect(detectLensSelfStopCommand("git status")).toBeNull();

  const stopFence = "```bash\n! systemctl --user restart lens-projects-run.service\n```";

  // 1) Cold-Shell positive: first trusted Run warns and sends nothing; trusted Run anyway with held prepare survives rerender and submits once.
  {
    const env = renderedChatFixture();
    let releasePrepare!: (prepared: TerminalShellPreparation) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => { releasePrepare = resolve; }));
    const { unmount } = render(
      <OperatorChatTranscript.Provider value={env.scope()}>
        <ChatTurn role="assistant" content={stopFence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    const runBtn = await screen.findByRole("button", { name: "Run" });
    trustedClick(runBtn);
    const confirmBtn = await screen.findByTestId("chat-code-run-confirm");
    expect(prepare).not.toHaveBeenCalled();
    expect(runBlock).not.toHaveBeenCalled();

    // Synthetic (untrusted) click on Run anyway must do nothing.
    fireEvent.click(confirmBtn);
    expect(prepare).not.toHaveBeenCalled();

    // Trusted click on Run anyway starts prepare and unmounts Run anyway while prepare is held.
    trustedClick(confirmBtn);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(screen.queryByTestId("chat-code-run-confirm")).toBeNull());

    releasePrepare({ started: true, preparationId: "self-stop-cold" });
    await vi.waitFor(() => expect(runBlock).toHaveBeenCalledTimes(1));
    expect(runBlock).toHaveBeenCalledExactlyOnceWith({
      command: "systemctl --user restart lens-projects-run.service",
      language: "bash",
      endpointId: ENDPOINT,
      attachId: "exact-drawer-attach",
    });
    unmount();
  }

  // 2) Warm-Shell positive: prepare resolves { started: false } while held -> submits once.
  {
    prepare.mockClear();
    runBlock.mockClear();
    const env = renderedChatFixture();
    let releasePrepare!: (prepared: TerminalShellPreparation) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => { releasePrepare = resolve; }));
    const { unmount } = render(
      <OperatorChatTranscript.Provider value={env.scope()}>
        <ChatTurn role="assistant" content={stopFence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    trustedClick(await screen.findByRole("button", { name: "Run" }));
    trustedClick(await screen.findByTestId("chat-code-run-confirm"));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    releasePrepare({ started: false });
    await vi.waitFor(() => expect(runBlock).toHaveBeenCalledTimes(1));
    unmount();
  }

  // 3) Cancel negative: dismisses warning and submits zero times.
  {
    prepare.mockClear();
    runBlock.mockClear();
    const env = renderedChatFixture();
    const { unmount } = render(
      <OperatorChatTranscript.Provider value={env.scope()}>
        <ChatTurn role="assistant" content={stopFence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    trustedClick(await screen.findByRole("button", { name: "Run" }));
    fireEvent.click(await screen.findByTestId("chat-code-run-cancel"));
    await vi.waitFor(() => expect(screen.queryByTestId("chat-code-run-warning")).toBeNull());
    expect(prepare).not.toHaveBeenCalled();
    expect(runBlock).not.toHaveBeenCalled();
    unmount();
  }

  // 4) Unmount during held prepare negative: submits zero times and discards preparation.
  {
    prepare.mockClear();
    finishPreparation.mockClear();
    runBlock.mockClear();
    const env = renderedChatFixture();
    let releasePrepare!: (prepared: TerminalShellPreparation) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => { releasePrepare = resolve; }));
    const { unmount } = render(
      <OperatorChatTranscript.Provider value={env.scope()}>
        <ChatTurn role="assistant" content={stopFence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    trustedClick(await screen.findByRole("button", { name: "Run" }));
    trustedClick(await screen.findByTestId("chat-code-run-confirm"));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    unmount();
    releasePrepare({ started: true, preparationId: "unmounted-prep" });
    await vi.waitFor(() =>
      expect(finishPreparation).toHaveBeenCalledWith({
        endpointId: ENDPOINT,
        preparationId: "unmounted-prep",
        accept: false,
      }),
    );
    expect(runBlock).not.toHaveBeenCalled();
  }

  // 5) Source/session change during held prepare negative: submits zero times and discards preparation.
  {
    prepare.mockClear();
    finishPreparation.mockClear();
    runBlock.mockClear();
    const env = renderedChatFixture();
    let currentSource = "source-A";
    let releasePrepare!: (prepared: TerminalShellPreparation) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => { releasePrepare = resolve; }));
    const { unmount } = render(
      <OperatorChatTranscript.Provider
        value={env.scope({ sourceKey: "source-A", sourceKeyNow: () => currentSource })}
      >
        <ChatTurn role="assistant" content={stopFence} metadata={{ markdownSettled: true }} />
      </OperatorChatTranscript.Provider>,
    );
    trustedClick(await screen.findByRole("button", { name: "Run" }));
    trustedClick(await screen.findByTestId("chat-code-run-confirm"));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    currentSource = "source-B";
    releasePrepare({ started: true, preparationId: "stale-source-prep" });
    await vi.waitFor(() =>
      expect(finishPreparation).toHaveBeenCalledWith({
        endpointId: ENDPOINT,
        preparationId: "stale-source-prep",
        accept: false,
      }),
    );
    expect(runBlock).not.toHaveBeenCalled();
    unmount();
  }
});
