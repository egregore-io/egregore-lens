// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ingestControlRequest } from "@/stores/controlRequests/controlRequests";
import { ChatContractProvider } from "./chatContractContext";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import { extractControlRequestDetails } from "./controlRequestFormat";
import type {
  ControlRequestContract,
  ControlRequestDiffLine,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts";

const { nativeResponse, readNativeChat } = vi.hoisted(() => ({
  nativeResponse: vi.fn(async () => ({ success: true })),
  readNativeChat: vi.fn(() => ({ sessionId: "native", pendingMessages: [], toolCalls: [], inFlight: false })),
}));
vi.mock("@/runtime", () => ({ useLensRuntime: () => ({ chat: { respondControl: nativeResponse } }) }));
vi.mock("@/stores/session/sessions", () => ({ useChatPort: readNativeChat }));
vi.mock("@/stores/ai/scaffolds", () => ({ useScaffoldPort: () => ({ getScaffold: () => undefined }) }));
vi.mock("./composer/ProjectScopeBar", () => ({ ProjectScopeBar: () => null }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function chat(
  requests: ControlRequestContract[],
  native = false,
  settledNotice: ControlRequestSettledNotice | null = null,
  children?: React.ReactNode,
) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "chat", scope: "primary", sessionId: native ? "native" : "plugin" },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
    addOns: {
      controlRequests: { requests, ...(settledNotice ? { settledNotice } : {}) },
      ...(native ? { queue: { pendingMessages: [] } } : {}),
    },
  });
  return (
    <ChatContractProvider contract={contract}>
      <AuxiliaryChatBar>{children}</AuxiliaryChatBar>
    </ChatContractProvider>
  );
}

function request(sessionId: string, respond = vi.fn(async () => {})): ControlRequestContract {
  return { id: "request", key: "key", sessionId, targetId: null, audience: "user",
    purpose: "tool_permission", instructions: "Read repository status", placement: "dock",
    metadata: {}, presentation: { kicker: "Test agent", title: "Read repository status", detail: "git status", actionLabels: { opaque: "Allow once" } },
    allowedActions: ["opaque"], respond, resolution: null };
}

it("renders the bound plugin request and answers the wire option through its responder", () => {
  const entry = request("plugin");
  const foreign = request("elsewhere");
  const view = render(chat([foreign, entry]));
  expect(screen.getByText("Read repository status")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(entry.respond).toHaveBeenCalledWith("opaque");
  expect(foreign.respond).not.toHaveBeenCalled();
  view.rerender(chat([{ ...entry, answering: true }]));
  expect((screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(chat([foreign]));
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  expect(readNativeChat).not.toHaveBeenCalled();
  expect(nativeResponse).not.toHaveBeenCalled();
});

it("preserves the native row, scoped runtime reply and removal on resolution", async () => {
  ingestControlRequest({ request_id: "native-request", session_id: "native", purpose: "task_wait",
    metadata: { command: "native command" }, allowed_actions: ["wait"] });
  const plugin = request("native");
  render(chat([plugin], true));
  expect(screen.getByText("Still running: native command")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Keep waiting" }));
  expect(nativeResponse).toHaveBeenCalledWith("native-request", "wait", { session_id: "native" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Keep waiting" })).toBeNull());
  expect(plugin.respond).not.toHaveBeenCalled();
});

it("does not approve a replacement request when mouse or Space is held across terminal settlement", () => {
  const originalMouseRequest: ControlRequestContract = {
    ...request("plugin"),
    id: "r1",
    key: "lane:r1",
    instructions: "First command",
    presentation: {
      kicker: "Agent · agy",
      title: "Bash: First command",
      detail: "echo first",
      actionLabels: { once: "Allow once" },
    },
    allowedActions: ["once"],
  };
  const replacementMouseRequest: ControlRequestContract = {
    ...request("plugin"),
    id: "r2",
    key: "lane:r2",
    instructions: "Second command",
    presentation: {
      kicker: "Agent · agy",
      title: "Bash: Second command",
      detail: "echo second",
      actionLabels: { once: "Allow once" },
    },
    allowedActions: ["once"],
  };

  // Mouse press-and-hold race: press r1, r1 settles in terminal, r2 swaps in, mouse releases.
  const mouseView = render(chat([originalMouseRequest, replacementMouseRequest]));
  const mouseBtn1 = screen.getByRole("button", { name: "Allow once" });
  mouseBtn1.focus();
  fireEvent.pointerDown(mouseBtn1);
  fireEvent.mouseDown(mouseBtn1);
  mouseView.rerender(chat([replacementMouseRequest]));
  const mouseBtn2 = screen.getByRole("button", { name: "Allow once" });
  expect(mouseBtn1.isConnected).toBe(false);
  expect(mouseBtn2).not.toBe(mouseBtn1);
  expect(document.activeElement).not.toBe(mouseBtn2);
  fireEvent.pointerUp(mouseBtn2);
  fireEvent.mouseUp(mouseBtn2);
  fireEvent.click(mouseBtn2);
  expect(originalMouseRequest.respond).not.toHaveBeenCalled();
  expect(replacementMouseRequest.respond).not.toHaveBeenCalled();
  // Fresh activation on r2 must still succeed.
  fireEvent.pointerDown(mouseBtn2);
  fireEvent.mouseDown(mouseBtn2);
  fireEvent.pointerUp(mouseBtn2);
  fireEvent.mouseUp(mouseBtn2);
  fireEvent.click(mouseBtn2);
  expect(replacementMouseRequest.respond).toHaveBeenCalledTimes(1);
  expect(replacementMouseRequest.respond).toHaveBeenCalledWith("once");
  mouseView.unmount();

  // Keyboard Space press-and-hold race: hold Space on focused r1, r1 settles, r2 swaps in, Space releases.
  const originalKeyboardRequest: ControlRequestContract = { ...originalMouseRequest, id: "r3", key: "lane:r3", respond: vi.fn(async () => {}) };
  const replacementKeyboardRequest: ControlRequestContract = { ...replacementMouseRequest, id: "r4", key: "lane:r4", respond: vi.fn(async () => {}) };
  const keyView = render(chat([originalKeyboardRequest, replacementKeyboardRequest]));
  const keyBtn1 = screen.getByRole("button", { name: "Allow once" });
  keyBtn1.focus();
  fireEvent.keyDown(keyBtn1, { key: " " });
  keyView.rerender(chat([replacementKeyboardRequest]));
  const keyBtn2 = screen.getByRole("button", { name: "Allow once" });
  expect(keyBtn1.isConnected).toBe(false);
  expect(keyBtn2).not.toBe(keyBtn1);
  expect(document.activeElement).not.toBe(keyBtn2);
  fireEvent.keyUp(keyBtn2, { key: " " });
  fireEvent.click(keyBtn2);
  expect(originalKeyboardRequest.respond).not.toHaveBeenCalled();
  expect(replacementKeyboardRequest.respond).not.toHaveBeenCalled();
  // Fresh activation on r4 must still succeed.
  fireEvent.keyDown(keyBtn2, { key: " " });
  fireEvent.keyUp(keyBtn2, { key: " " });
  fireEvent.click(keyBtn2);
  expect(replacementKeyboardRequest.respond).toHaveBeenCalledTimes(1);
  expect(replacementKeyboardRequest.respond).toHaveBeenCalledWith("once");
});

it("renders mock-up v2 permission bar: countdown, pager, expandable details, and unfocused 1-4 shortcuts", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-11-26T12:00:00Z"));
    const now = Date.now();
    const bashPermissionRequest: ControlRequestContract = {
      ...request("plugin"),
      id: "r1",
      key: "lane:r1",
      allowedActions: ["once", "deny"],
      presentation: {
        kicker: "Von · agy",
        title: "Bash: Run release checks",
        detail: "cargo test --workspace",
        actionLabels: { once: "Allow once", deny: "Reject once" },
        actionTones: { once: "primary", deny: "danger" },
        actionShortcuts: { once: "1", deny: "2" },
        deadlineAtMs: now + 21_000,
        deadlineMs: 60_000,
        details: {
          previewLine: "cargo test --workspace",
          command: "cargo test --workspace \\\n  && cargo clippy",
        },
      },
    };
    const editPermissionRequest: ControlRequestContract = {
      ...request("plugin"),
      id: "r2",
      key: "lane:r2",
      allowedActions: ["once", "deny"],
      presentation: {
        kicker: "Von · agy",
        title: "Edit: Update agy delivery",
        actionLabels: { once: "Allow once", deny: "Reject once" },
        actionTones: { once: "primary", deny: "danger" },
        actionShortcuts: { once: "1", deny: "2" },
        details: {
          path: "crates/daemon/src/delivery/agy.rs",
          previewLine: "crates/daemon/src/delivery/agy.rs  + if ready()",
          diffLines: [
            { kind: "del", text: "- clear_saved_draft(&pane)?;" },
            { kind: "add", text: "+ if ready() { clear_saved_draft(&pane)?; }" },
          ],
        },
      },
    };

    render(chat([bashPermissionRequest, editPermissionRequest], false, null, <textarea aria-label="Message Von" />));
    expect(screen.getByText("Von · agy")).toBeTruthy();
    expect(screen.getByText("Bash: Run release checks")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();

    // Countdown switches to low warning tone at <= 20s.
    const countdown = screen.getByLabelText("Time remaining 0:21");
    expect(countdown.getAttribute("data-low")).toBe("false");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByLabelText("Time remaining 0:19").getAttribute("data-low")).toBe("true");

    // Expand details via clickable 1-line preview and collapse via chevron.
    const chevron = screen.getByRole("button", { name: "Expand details" });
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "cargo test --workspace" }));
    expect(screen.getByRole("button", { name: "Collapse details" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/cargo clippy/)).toBeTruthy();

    // Primary and danger tone classes on buttons.
    expect(screen.getByRole("button", { name: "Allow once" }).className).toContain("lens-composer-auxbar-control-btn-primary");
    expect(screen.getByRole("button", { name: "Reject once" }).className).toContain("lens-composer-auxbar-control-btn-danger");

    // Keyboard 1-4 must NOT hijack typing inside the composer textarea.
    const textarea = screen.getByRole("textbox", { name: "Message Von" });
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "1" });
    expect(bashPermissionRequest.respond).not.toHaveBeenCalled();

    // Queue pager inspects second request (with diff lines), then shortcut "2" answers when focus stays in this bar's scope.
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(screen.getByText("2/2")).toBeTruthy();
    const r2Title = screen.getByText("Edit: Update agy delivery");
    expect(r2Title).toBeTruthy();
    expect(screen.getByText("crates/daemon/src/delivery/agy.rs")).toBeTruthy();
    const permRow = r2Title.closest(".lens-composer-auxbar-perm") as HTMLElement;
    permRow.focus();
    fireEvent.keyDown(permRow, { key: "2" });
    expect(editPermissionRequest.respond).toHaveBeenCalledWith("deny");
    expect(bashPermissionRequest.respond).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("scopes 1-4 shortcuts strictly to the focused pane across both sibling mount orders, native panes, unrelated panes, and body", () => {
  const makeRequest = (sessionId: string, id: string) => ({
    ...request(sessionId, vi.fn(async () => {})),
    id,
    key: `${sessionId}:${id}`,
    allowedActions: ["once", "deny"],
    presentation: {
      kicker: `${sessionId} · agy`,
      title: `Bash: ${id}`,
      detail: `echo ${id}`,
      actionLabels: { once: "Allow once", deny: "Reject once" },
      actionTones: { once: "primary" as const, deny: "danger" as const },
      actionShortcuts: { once: "1", deny: "2" },
    },
  });

  const renderPane = (
    paneId: string,
    sessionId: string,
    req: ControlRequestContract | null,
    opts?: { native?: boolean },
  ) => {
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: paneId, scope: "primary", sessionId },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: {
        controlRequests: { requests: req ? [req] : [] },
        ...(opts?.native ? { queue: { pendingMessages: [] } } : {}),
      },
    });
    return (
      <div
        key={paneId}
        data-surface-frame="split"
        data-surface-id={paneId}
        tabIndex={-1}
        data-testid={paneId}
      >
        <div className="lens-chat-shell-root">
          <div tabIndex={-1} data-testid={`${paneId}-history`}>
            Transcript {paneId}
          </div>
          <ChatContractProvider contract={contract}>
            <AuxiliaryChatBar>
              <textarea aria-label={`Message ${paneId}`} />
              <select aria-label={`Select ${paneId}`}>
                <option value="1">One</option>
              </select>
              <div role="menu" tabIndex={-1} data-testid={`${paneId}-menu`}>
                Menu
              </div>
              <div className="cm-editor" tabIndex={-1} data-testid={`${paneId}-cm`}>
                Editor
              </div>
            </AuxiliaryChatBar>
          </ChatContractProvider>
        </div>
      </div>
    );
  };

  for (const order of [["pane-a", "pane-b"], ["pane-b", "pane-a"]] as const) {
    const reqA = makeRequest("session-a", `req-a-${order[0]}`);
    const reqB = makeRequest("session-b", `req-b-${order[0]}`);
    const panes = {
      "pane-a": renderPane("pane-a", "session-a", reqA),
      "pane-b": renderPane("pane-b", "session-b", reqB),
    };
    const view = render(
      <div>
        {panes[order[0]]}
        {panes[order[1]]}
        {renderPane("pane-native", "native", null, { native: true })}
        <div data-pane-id="pane-unrelated" tabIndex={-1} data-testid="pane-unrelated">
          Unrelated panel
        </div>
      </div>,
    );

    // Focus in native chat pane -> answers NEITHER sibling plugin session.
    const nativeHistory = screen.getByTestId("pane-native-history");
    nativeHistory.focus();
    fireEvent.keyDown(nativeHistory, { key: "1" });
    expect(reqA.respond).not.toHaveBeenCalled();
    expect(reqB.respond).not.toHaveBeenCalled();

    // Focus in unrelated pane -> answers NEITHER.
    const unrelated = screen.getByTestId("pane-unrelated");
    unrelated.focus();
    fireEvent.keyDown(unrelated, { key: "1" });
    expect(reqA.respond).not.toHaveBeenCalled();
    expect(reqB.respond).not.toHaveBeenCalled();

    // Focus on document.body (unfocused) -> answers NEITHER.
    unrelated.blur();
    fireEvent.keyDown(document.body, { key: "1" });
    fireEvent.keyDown(window, { key: "1" });
    expect(reqA.respond).not.toHaveBeenCalled();
    expect(reqB.respond).not.toHaveBeenCalled();

    // Modifiers / composing / repeat / blocked targets inside pane A -> must NOT answer.
    const historyA = screen.getByTestId("pane-a-history");
    historyA.focus();
    fireEvent.keyDown(historyA, { key: "1", shiftKey: true });
    fireEvent.keyDown(historyA, { key: "1", ctrlKey: true });
    fireEvent.keyDown(historyA, { key: "1", metaKey: true });
    fireEvent.keyDown(historyA, { key: "1", altKey: true });
    fireEvent.keyDown(historyA, { key: "1", repeat: true });
    fireEvent.keyDown(historyA, { key: "1", isComposing: true });
    const selectA = screen.getByLabelText("Select pane-a");
    selectA.focus();
    fireEvent.keyDown(selectA, { key: "1" });
    const menuA = screen.getByTestId("pane-a-menu");
    menuA.focus();
    fireEvent.keyDown(menuA, { key: "1" });
    const cmA = screen.getByTestId("pane-a-cm");
    cmA.focus();
    fireEvent.keyDown(cmA, { key: "1" });
    expect(reqA.respond).not.toHaveBeenCalled();
    expect(reqB.respond).not.toHaveBeenCalled();

    // Focus in pane A -> digit 1 answers ONLY pane A.
    historyA.focus();
    fireEvent.keyDown(historyA, { key: "1" });
    expect(reqA.respond).toHaveBeenCalledTimes(1);
    expect(reqA.respond).toHaveBeenCalledWith("once");
    expect(reqB.respond).not.toHaveBeenCalled();

    // Focus in pane B -> digit 2 answers ONLY pane B.
    const historyB = screen.getByTestId("pane-b-history");
    historyB.focus();
    fireEvent.keyDown(historyB, { key: "2" });
    expect(reqB.respond).toHaveBeenCalledTimes(1);
    expect(reqB.respond).toHaveBeenCalledWith("deny");
    expect(reqA.respond).toHaveBeenCalledTimes(1);

    view.unmount();
  }

  // Focus inside bar's own non-input region answers ONLY that bar, not its sibling.
  const barReqA = makeRequest("session-a", "bar-a");
  const barReqB = makeRequest("session-b", "bar-b");
  const barView = render(
    <div>
      {renderPane("pane-bar-a", "session-a", barReqA)}
      {renderPane("pane-bar-b", "session-b", barReqB)}
    </div>,
  );
  const permRowB = screen.getByTestId("pane-bar-b").querySelector(".lens-composer-auxbar-perm") as HTMLElement;
  expect(permRowB).toBeTruthy();
  permRowB.focus();
  fireEvent.keyDown(permRowB, { key: "1" });
  expect(barReqB.respond).toHaveBeenCalledTimes(1);
  expect(barReqB.respond).toHaveBeenCalledWith("once");
  expect(barReqA.respond).not.toHaveBeenCalled();
  barView.unmount();
});

it("renders malformed or mixed control request details without crashing", () => {
  const malformed: ControlRequestContract = {
    ...request("plugin"),
    id: "malformed",
    key: "lane:malformed",
    allowedActions: ["once", "deny"],
    presentation: {
      kicker: "Von · agy",
      title: "Edit: Mixed diff payload",
      actionLabels: { once: "Allow once", deny: "Reject once" },
      actionTones: { once: "primary", deny: "danger" },
      details: {
        path: "src/mixed.ts",
        previewLine: "src/mixed.ts  + safe",
        diffLines: [
          { kind: "del", text: "- old" },
          "- raw del\n+ raw add",
          null,
          42,
          { path: "src/mixed.ts", oldText: "before", newText: "after" },
          { kind: "add", text: { nested: true } },
        ] as unknown as readonly ControlRequestDiffLine[],
      },
    },
  };

  render(chat([malformed]));
  expect(screen.getByText("Edit: Mixed diff payload")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
  expect(screen.getByText(/- old/)).toBeTruthy();
  expect(screen.getByText(/\+ raw add/)).toBeTruthy();
  expect(screen.getByText(/\+ after/)).toBeTruthy();
});

it("renders two-file permission diffs as faithful full arguments without showing only the first filename", () => {
  const twoFileDetails = extractControlRequestDetails(undefined, [
    { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
    { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
  ]);
  const multiFileReq: ControlRequestContract = {
    ...request("plugin"),
    id: "two-file",
    key: "lane:two-file",
    allowedActions: ["once", "deny"],
    presentation: {
      kicker: "Von · agy",
      title: "Edit: Update two files",
      actionLabels: { once: "Allow once", deny: "Reject once" },
      actionTones: { once: "primary", deny: "danger" },
      details: twoFileDetails,
    },
  };

  const view = render(chat([multiFileReq]));
  // Collapsed preview must not claim only src/a.ts.
  const previewBtn = screen.getByRole("button", { name: "src/a.ts (+1 file)" });
  expect(previewBtn).toBeTruthy();
  fireEvent.click(previewBtn);
  // Expanded view must NOT render a single-file path banner claiming only src/a.ts.
  expect(view.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
  const pre = view.container.querySelector(".lens-composer-auxbar-perm-pre");
  expect(pre?.textContent).toContain("src/a.ts");
  expect(pre?.textContent).toContain("src/b.ts");
  expect(pre?.textContent).toContain("a2");
  expect(pre?.textContent).toContain("b2");
  view.unmount();

  // Direct pre-built multi-file diffLines passed through normalizeControlRequestDetails also falls back safely.
  const directMulti: ControlRequestContract = {
    ...multiFileReq,
    id: "two-file-direct",
    key: "lane:two-file-direct",
    presentation: {
      ...multiFileReq.presentation!,
      details: {
        path: "src/a.ts",
        previewLine: "src/a.ts  + a2",
        diffLines: [
          { kind: "ctx", text: "diff --git a/src/a.ts b/src/a.ts" },
          { kind: "del", text: "-a1" },
          { kind: "add", text: "+a2" },
          { kind: "ctx", text: "diff --git a/src/b.ts b/src/b.ts" },
          { kind: "del", text: "-b1" },
          { kind: "add", text: "+b2" },
        ],
      },
    },
  };
  const directView = render(chat([directMulti]));
  fireEvent.click(screen.getByRole("button", { name: "src/a.ts (+1 file)" }));
  expect(directView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
  const directPre = directView.container.querySelector(".lens-composer-auxbar-perm-pre");
  expect(directPre?.textContent).toContain("src/a.ts");
  expect(directPre?.textContent).toContain("src/b.ts");
  expect(directPre?.textContent).toContain("+a2");
  expect(directPre?.textContent).toContain("+b2");
  directView.unmount();

  // Combined single-file sources: { edits: [A] } + separate content [B], and { diff: [A], edits: [B] }.
  const combinedCases = [
    {
      id: "combined-edits-content",
      details: extractControlRequestDetails(
        { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
        [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
      ),
    },
    {
      id: "combined-diff-edits",
      details: extractControlRequestDetails({
        diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
        edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
      }),
    },
  ];
  for (const item of combinedCases) {
    const combinedReq: ControlRequestContract = {
      ...multiFileReq,
      id: item.id,
      key: `lane:${item.id}`,
      presentation: { ...multiFileReq.presentation!, details: item.details },
    };
    const combinedView = render(chat([combinedReq]));
    fireEvent.click(screen.getByRole("button", { name: "src/a.ts (+1 file)" }));
    expect(combinedView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
    const combinedPre = combinedView.container.querySelector(".lens-composer-auxbar-perm-pre");
    expect(combinedPre?.textContent).toContain("src/a.ts");
    expect(combinedPre?.textContent).toContain("a2");
    expect(combinedPre?.textContent).toContain("src/b.ts");
    expect(combinedPre?.textContent).toContain("b2");
    combinedView.unmount();
  }

  // Same-file two distinct sources never hides the second hunk.
  const sameFileDistinctReq: ControlRequestContract = {
    ...multiFileReq,
    id: "same-file-distinct",
    key: "lane:same-file-distinct",
    presentation: {
      ...multiFileReq.presentation!,
      details: extractControlRequestDetails({
        diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
        edits: [{ path: "src/a.ts", oldText: "a3", newText: "a4" }],
      }),
    },
  };
  const sameFileView = render(chat([sameFileDistinctReq]));
  fireEvent.click(screen.getByRole("button", { name: "src/a.ts (+other edits)" }));
  expect(sameFileView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
  const sameFilePre = sameFileView.container.querySelector(".lens-composer-auxbar-perm-pre");
  expect(sameFilePre?.textContent).toContain("a2");
  expect(sameFilePre?.textContent).toContain("a4");
  sameFileView.unmount();

  // Single-file direct edit with identical content mirror keeps concise collapsed preview and faithful raw expanded payload.
  const mirrorReq: ControlRequestContract = {
    ...multiFileReq,
    id: "single-file-mirror",
    key: "lane:single-file-mirror",
    presentation: {
      ...multiFileReq.presentation!,
      details: extractControlRequestDetails(
        { path: "src/a.ts", old_string: "a1", new_string: "a2" },
        [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }],
      ),
    },
  };
  const mirrorView = render(chat([mirrorReq]));
  expect(screen.getByRole("button", { name: /src\/a\.ts\s+- a1/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
  expect(mirrorView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
  const mirrorPre = mirrorView.container.querySelector(".lens-composer-auxbar-perm-pre");
  expect(JSON.parse(mirrorPre!.textContent!)).toEqual({
    rawInput: { path: "src/a.ts", old_string: "a1", new_string: "a2" },
    content: [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }],
  });
  mirrorView.unmount();

  // Required invariant: for every complex/tricky payload, EVERY key and EVERY array element is present in the expanded view.
  const assertEveryKeyAndElementPresent = (text: string, value: unknown): void => {
    if (value === undefined) return;
    if (value === null || typeof value !== "object") {
      expect(text).toContain(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) assertEveryKeyAndElementPresent(text, item);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      expect(text).toContain(JSON.stringify(key));
      assertEveryKeyAndElementPresent(text, entry);
    }
  };

  const failClosedCases: ReadonlyArray<{
    id: string;
    rawInput: unknown;
    extraContent?: unknown;
    mustContain: readonly string[];
  }> = [
    {
      id: "multi-file-content",
      rawInput: undefined,
      extraContent: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
      mustContain: ["src/a.ts", "a2", "src/b.ts", "b2"],
    },
    {
      id: "combined-edits-and-content",
      rawInput: { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      extraContent: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
      mustContain: ["src/a.ts", "a2", "src/b.ts", "b2"],
    },
    {
      id: "combined-diff-and-edits",
      rawInput: {
        diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
        edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
      },
      mustContain: ["src/a.ts", "a2", "src/b.ts", "b2"],
    },
    {
      id: "cmd-plus-diff-content",
      rawInput: { command: "npm test" },
      extraContent: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
      mustContain: ["npm test", "src/b.ts", "b2"],
    },
    {
      id: "cmd-plus-text-content",
      rawInput: { command: "npm test" },
      extraContent: [{ type: "text", text: "extra B" }],
      mustContain: ["npm test", "extra B"],
    },
    {
      id: "shallow-plus-deep-input",
      rawInput: {
        edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
        nested: { l1: { l2: { l3: { l4: { l5: { path: "src/b.ts", oldText: "b1", newText: "b2" } } } } } },
      },
      mustContain: ["src/a.ts", "a2", "src/b.ts", "b2"],
    },
    {
      id: "shallow-plus-deep-content",
      rawInput: { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      extraContent: [[[[[{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }]]]]],
      mustContain: ["src/a.ts", "a2", "src/b.ts", "b2"],
    },
    {
      id: "diff-plus-text-content",
      rawInput: { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      extraContent: [{ type: "text", text: "extra note B" }],
      mustContain: ["src/a.ts", "a2", "extra note B"],
    },
    {
      id: "replace-all-plus-content-diff",
      rawInput: { replace_all: true },
      extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
      mustContain: ['"replace_all": true', "notes.md"],
    },
    {
      id: "inline-edit-replace-all",
      rawInput: {
        path: "notes.md",
        old_string: "a",
        new_string: "b",
        replace_all: true,
      },
      mustContain: ['"replace_all": true', "notes.md"],
    },
    {
      id: "inline-edit-line-zero",
      rawInput: {
        path: "notes.md",
        old_string: "a",
        new_string: "b",
        line: 0,
      },
      mustContain: ['"line": 0', "notes.md"],
    },
    {
      id: "cmd-recursive-bool",
      rawInput: {
        command: "rm file",
        recursive: true,
      },
      mustContain: ["rm file", '"recursive": true'],
    },
    {
      id: "args-positional-bundle-plus-diff",
      rawInput: { arguments: [false, 0, 7] },
      extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
      mustContain: ['"arguments"', "false", "0", "7", "notes.md"],
    },
    {
      id: "args-false-plus-diff",
      rawInput: { arguments: [false] },
      extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
      mustContain: ['"arguments"', "false", "notes.md"],
    },
    {
      id: "args-zero-plus-diff",
      rawInput: { arguments: [0] },
      extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
      mustContain: ['"arguments"', "0", "notes.md"],
    },
    {
      id: "args-seven-plus-diff",
      rawInput: { arguments: [7] },
      extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
      mustContain: ['"arguments"', "7", "notes.md"],
    },
    {
      id: "diff-plus-extra-true",
      rawInput: { path: "notes.md", old_string: "a", new_string: "b" },
      extraContent: [true],
      mustContain: ["notes.md", "true"],
    },
    {
      id: "diff-plus-extra-null",
      rawInput: { path: "notes.md", old_string: "a", new_string: "b" },
      extraContent: [null],
      mustContain: ["notes.md", "null"],
    },
  ];
  for (const item of failClosedCases) {
    const req: ControlRequestContract = {
      ...multiFileReq,
      id: item.id,
      key: `lane:${item.id}`,
      presentation: {
        ...multiFileReq.presentation!,
        details: extractControlRequestDetails(item.rawInput, item.extraContent),
      },
    };
    const failView = render(chat([req]));
    fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
    expect(failView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
    const preEl = failView.container.querySelector(".lens-composer-auxbar-perm-pre");
    const expandedText = preEl?.textContent ?? "";
    for (const expectedText of item.mustContain) {
      expect(expandedText).toContain(expectedText);
    }
    assertEveryKeyAndElementPresent(expandedText, item.rawInput);
    assertEveryKeyAndElementPresent(expandedText, item.extraContent);
    failView.unmount();
  }

  // Pure command keeps concise 1-line collapsed preview and faithful raw payload when expanded.
  const pureCmdReq: ControlRequestContract = {
    ...multiFileReq,
    id: "pure-cmd",
    key: "lane:pure-cmd",
    presentation: {
      ...multiFileReq.presentation!,
      details: extractControlRequestDetails({ command: "npm test" }),
    },
  };
  const pureCmdView = render(chat([pureCmdReq]));
  expect(screen.getByRole("button", { name: "npm test" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
  expect(pureCmdView.container.querySelector(".lens-composer-auxbar-perm-path")).toBeNull();
  expect(
    JSON.parse(pureCmdView.container.querySelector(".lens-composer-auxbar-perm-pre")!.textContent!),
  ).toEqual({ command: "npm test" });
  pureCmdView.unmount();
});

it("shows quiet settled feedback for lens, terminal, expired, and unknown outcomes and auto-retires", () => {
  vi.useFakeTimers();
  try {
    const cases: ControlRequestSettledNotice[] = [
      { key: "k1", state: "lens", summary: "Answered in Lens", detail: "Tool approval", settledAtMs: 1 },
      { key: "k2", state: "tui", summary: "Answered", detail: "Tool approval", settledAtMs: 2 },
      { key: "k3", state: "expired", summary: "Expired", detail: "Tool approval", settledAtMs: 3 },
      { key: "k4", state: "unknown", summary: "Outcome unknown", detail: "Check the terminal", settledAtMs: 4 },
    ];
    const view = render(chat([], false, cases[0]));
    expect(screen.getByText("Answered in Lens")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2800); });
    expect(screen.queryByText("Answered in Lens")).toBeNull();

    view.rerender(chat([], false, cases[1]));
    expect(screen.getByText("in the terminal")).toBeTruthy();

    view.rerender(chat([], false, cases[2]));
    expect(screen.getByText("Expired")).toBeTruthy();

    view.rerender(chat([], false, cases[3]));
    expect(screen.getByText("Outcome unknown")).toBeTruthy();
    expect(screen.getByText("Check the terminal")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2800); });
    expect(screen.queryByText("Outcome unknown")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("renders form question cards with single/multi/_other, bool/text/number, required gating, and Decline", () => {
  const respond = vi.fn(async () => {});
  const formReq: ControlRequestContract = {
    ...request("plugin", respond),
    id: "form-1",
    key: "lane:form-1",
    purpose: "elicitation_form",
    allowedActions: ["accept", "decline"],
    presentation: {
      kind: "form",
      kicker: "Navigator · claude",
      title: "Configure service",
      actionLabels: { accept: "Accept", decline: "Decline" },
      actionTones: { accept: "primary", decline: "danger" },
      formPrompt: {
        layout: "questions",
        fields: [
          {
            id: "question_0",
            label: "Database",
            description: "Which database should store state?",
            type: "single",
            options: [
              { value: "PostgreSQL", label: "PostgreSQL", description: "ACID relational store" },
              { value: "SQLite", label: "SQLite", description: "Embedded file store" },
            ],
            otherField: {
              id: "question_0_other",
              label: "Database (Other)",
              description: "Custom answer for: Which database should store state?",
            },
          },
          {
            id: "question_1",
            label: "Features",
            description: "Which features should be enabled?",
            type: "multi",
            options: [
              { value: "Auth", label: "Auth", description: "Token auth" },
              { value: "Logging", label: "Logging", description: "JSON logs" },
            ],
            otherField: {
              id: "question_1_other",
              label: "Features (Other)",
              description: "Custom answer for: Which features should be enabled?",
            },
          },
          { id: "confirm", label: "Confirm", type: "bool", required: true },
          { id: "retries", label: "Retries", type: "number", required: true },
          { id: "notes", label: "Notes", description: "Optional rollout notes", type: "text" },
        ],
      },
    },
  };

  const view = render(chat([formReq]));
  expect(screen.getByText("Navigator · claude")).toBeTruthy();
  expect(screen.getByText("Configure service")).toBeTruthy();
  expect(screen.getByText("Which database should store state?")).toBeTruthy();
  expect(screen.getByText("ACID relational store")).toBeTruthy();
  expect(screen.getByText("Embedded file store")).toBeTruthy();
  expect(screen.getByText("1/5")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: "Auth" })).toBeNull();

  // Single-select chip and _other are mutually exclusive: typing _other clears chip, clicking chip clears _other.
  const pgRadio = screen.getByRole("radio", { name: "PostgreSQL" });
  const dbOther = screen.getByLabelText("Database (Other)") as HTMLInputElement;
  expect(pgRadio.closest('[data-layout="cards"]')).toBeTruthy();
  expect(pgRadio.querySelector(".lens-composer-auxbar-choice-mark")?.textContent).toBe("a");
  expect(pgRadio.querySelector(".lens-composer-auxbar-chip-desc")?.textContent).toBe("ACID relational store");
  expect(dbOther.closest(".lens-composer-auxbar-write-in")).toBeTruthy();
  expect(dbOther.placeholder).toBe("Type your own answer...");
  fireEvent.click(pgRadio);
  expect(pgRadio.getAttribute("aria-checked")).toBe("true");
  fireEvent.change(dbOther, { target: { value: "DuckDB" } });
  expect(pgRadio.getAttribute("aria-checked")).toBe("false");
  expect(dbOther.value).toBe("DuckDB");
  fireEvent.click(pgRadio);
  expect(pgRadio.getAttribute("aria-checked")).toBe("true");
  expect(dbOther.value).toBe("");

  // Multi-select allows chips AND _other simultaneously on page 2/5.
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("2/5")).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "PostgreSQL" })).toBeNull();
  const auth = screen.getByRole("checkbox", { name: "Auth" });
  expect(auth.querySelector(".lens-composer-auxbar-choice-mark > svg")).toBeTruthy();
  fireEvent.click(auth);
  expect(auth.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("checkbox", { name: "Logging" }));
  fireEvent.change(screen.getByLabelText("Features (Other)"), { target: { value: "Rate limiting" } });

  // Required bool (3/5) and number (4/5) keep Accept disabled on the last page (5/5) until filled.
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("3/5")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("4/5")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("5/5")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  const accept = screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement;
  expect(accept.disabled).toBe(true);
  expect(accept.classList.contains("lens-composer-auxbar-control-btn-primary")).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.getByText("3/5")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("4/5")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Retries"), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("5/5")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement).disabled).toBe(false);

  // Blank optional text field omitted from payload.
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  expect(respond).toHaveBeenCalledWith("accept", {
    question_0: "PostgreSQL",
    question_1: ["Auth", "Logging"],
    question_1_other: "Rate limiting",
    confirm: true,
    retries: 3,
  });

  // Decline sends action without content.
  const decline = screen.getByRole("button", { name: "Decline" });
  expect(decline.classList.contains("lens-composer-auxbar-control-btn-danger")).toBe(true);
  fireEvent.click(decline);
  expect(respond).toHaveBeenLastCalledWith("decline");
  view.unmount();
});

it("isolates form drafts, guards held presses across q1 -> q2 replacement, and blocks 1-4 shortcuts while typing in form inputs", () => {
  const makeForm = (id: string, title: string, initialText?: string): ControlRequestContract => ({
    ...request("plugin", vi.fn(async () => {})),
    id,
    key: `lane:${id}`,
    purpose: "elicitation_form",
    allowedActions: ["accept", "decline"],
    presentation: {
      kind: "form",
      kicker: "Navigator · claude",
      title,
      actionLabels: { accept: "Accept", decline: "Decline" },
      actionTones: { accept: "primary", decline: "danger" },
      formPrompt: {
        fields: [{ id: "answer", label: "Answer", type: "text", required: true }],
        ...(initialText ? { initialValues: { answer: initialText } } : {}),
      },
    },
  });

  const q1 = makeForm("q1", "Question one", "prefilled-q1");
  const q2 = makeForm("q2", "Question two", "prefilled-q2");

  const view = render(chat([q1, q2]));
  const input1 = screen.getByLabelText("Answer") as HTMLInputElement;
  fireEvent.change(input1, { target: { value: "typed-for-q1" } });
  expect(input1.value).toBe("typed-for-q1");

  // Hold mouse on q1 Accept while q1 settles in terminal and q2 swaps in.
  const accept1 = screen.getByRole("button", { name: "Accept" });
  fireEvent.pointerDown(accept1);
  fireEvent.mouseDown(accept1);
  view.rerender(chat([q2]));

  // Draft from q1 MUST NOT leak into q2.
  const input2 = screen.getByLabelText("Answer") as HTMLInputElement;
  expect(input2.value).toBe("prefilled-q2");

  // Release held mouse on q2 Accept MUST NOT submit q2.
  const accept2 = screen.getByRole("button", { name: "Accept" });
  fireEvent.pointerUp(accept2);
  fireEvent.mouseUp(accept2);
  fireEvent.click(accept2);
  expect(q1.respond).not.toHaveBeenCalled();
  expect(q2.respond).not.toHaveBeenCalled();

  // Keyboard Space press-and-hold race across q1 -> q2 settlement also must not submit q2.
  const q3 = makeForm("q3", "Question three", "prefilled-q3");
  const q4 = makeForm("q4", "Question four", "prefilled-q4");
  const keyView = render(chat([q3, q4]));
  const keyAccept1 = keyView.getAllByRole("button", { name: "Accept" }).at(-1)!;
  keyAccept1.focus();
  fireEvent.keyDown(keyAccept1, { key: " " });
  keyView.rerender(chat([q4]));
  const keyAccept2 = keyView.getAllByRole("button", { name: "Accept" }).at(-1)!;
  fireEvent.keyUp(keyAccept2, { key: " " });
  fireEvent.click(keyAccept2);
  expect(q3.respond).not.toHaveBeenCalled();
  expect(q4.respond).not.toHaveBeenCalled();
  keyView.unmount();

  // Typing digits 1-4 inside a form input must never trigger shortcuts on a sibling pane.
  const siblingPerm: ControlRequestContract = {
    ...request("other-session", vi.fn(async () => {})),
    id: "perm-sib",
    key: "other:perm-sib",
    allowedActions: ["once"],
    presentation: {
      kicker: "Von · agy",
      title: "Bash: echo hi",
      actionLabels: { once: "Allow once" },
      actionTones: { once: "primary" },
      actionShortcuts: { once: "1" },
    },
  };
  const sibContract = createChatPlaneContract().buildConversation({
    identity: { chatId: "sib", scope: "primary", sessionId: "other-session" },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
    addOns: { controlRequests: { requests: [siblingPerm] } },
  });
  const dualView = render(
    <div>
      <div data-surface-id="pane-form">{chat([q2])}</div>
      <div data-surface-id="pane-perm">
        <ChatContractProvider contract={sibContract}>
          <AuxiliaryChatBar />
        </ChatContractProvider>
      </div>
    </div>,
  );
  const formInputs = dualView.getAllByLabelText("Answer");
  const activeFormInput = formInputs[formInputs.length - 1]!;
  activeFormInput.focus();
  fireEvent.keyDown(activeFormInput, { key: "1" });
  expect(siblingPerm.respond).not.toHaveBeenCalled();
  expect(q2.respond).not.toHaveBeenCalled();

  dualView.unmount();
  view.unmount();
});

it("pages multi-question cards in chat with keyboard-safe focus, exact requestIdentity resets, unpaired _other grouping, and safe clamping", () => {
  const makeQuestionReq = (
    id: string,
    fields: NonNullable<NonNullable<ControlRequestContract["presentation"]>["formPrompt"]>["fields"],
    respond = vi.fn(async () => {}),
    key = `lane:${id}`,
  ): ControlRequestContract => ({
    ...request("plugin", respond),
    id,
    key,
    purpose: "elicitation_form",
    allowedActions: ["accept", "decline"],
    presentation: {
      kind: "form",
      kicker: "Navigator · claude",
      title: "Architecture questions",
      actionLabels: { accept: "Send", decline: "Decline" },
      actionTones: { accept: "primary", decline: "danger" },
      formPrompt: { layout: "questions", fields },
    },
  });

  // Negative case 0: ordinary multi-field MCP forms in chat (explicit "form" OR omitted layout) stay unpaged.
  for (const layout of ["form", undefined] as const) {
    const mcpFormReq: ControlRequestContract = {
      ...request("plugin", vi.fn(async () => {})),
      id: `mcp-form-${layout ?? "default"}`,
      key: `lane:mcp-form-${layout ?? "default"}`,
      purpose: "elicitation_form",
      allowedActions: ["accept", "decline"],
      presentation: {
        kind: "form",
        kicker: "Navigator · mcp",
        title: "Server settings",
        actionLabels: { accept: "Accept", decline: "Decline" },
        actionTones: { accept: "primary", decline: "danger" },
        formPrompt: {
          ...(layout ? { layout } : {}),
          fields: [
            { id: "host", label: "Host", type: "text", required: true },
            { id: "port", label: "Port", type: "number", required: true },
          ],
        },
      },
    };
    const mcpView = render(chat([mcpFormReq]));
    expect(screen.getByLabelText("Host")).toBeTruthy();
    expect(screen.getByLabelText("Port")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.queryByText("1/2")).toBeNull();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    mcpView.unmount();
  }

  // Negative case 1: single-question card renders directly with no pager.
  const singleReq = makeQuestionReq("single-1", [
    {
      id: "question_0",
      label: "Storage",
      type: "single",
      options: [{ value: "pg", label: "PostgreSQL" }],
      otherField: { id: "question_0_other", label: "Storage (Other)" },
    },
  ]);
  const singleView = render(chat([singleReq]));
  expect(screen.getByText("Storage")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  expect(screen.queryByText("1/1")).toBeNull();
  expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  singleView.unmount();

  // Negative case 2: single question with unpaired <id>_other write-in companion stays unpaged.
  const unpairedSingleReq = makeQuestionReq("single-unpaired", [
    {
      id: "question_0",
      label: "Storage",
      type: "single",
      options: [{ value: "pg", label: "PostgreSQL" }],
    },
    {
      id: "question_0_other",
      label: "Storage (Other)",
      type: "text",
      writeIn: true,
    },
  ]);
  const unpairedView = render(chat([unpairedSingleReq]));
  expect(screen.getByText("Storage")).toBeTruthy();
  expect(screen.getByLabelText("Storage (Other)")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  unpairedView.unmount();

  // Positive case: 4-question card pages 1/4 -> 4/4, keeps buttons mounted & focus safe,
  // preserves answers, clamps on shrink, and resets on exact requestIdentity change even with same key.
  const respond4 = vi.fn(async () => {});
  const fourFields = [
    {
      id: "question_0",
      label: "Database",
      type: "single" as const,
      options: [
        { value: "PostgreSQL", label: "PostgreSQL" },
        { value: "SQLite", label: "SQLite" },
      ],
      otherField: { id: "question_0_other", label: "Database (Other)" },
    },
    {
      id: "question_1",
      label: "Cache",
      type: "single" as const,
      options: [
        { value: "Redis", label: "Redis" },
        { value: "None", label: "None" },
      ],
      otherField: { id: "question_1_other", label: "Cache (Other)" },
    },
    {
      id: "question_2",
      label: "Signals",
      type: "multi" as const,
      options: [
        { value: "Metrics", label: "Metrics" },
        { value: "Traces", label: "Traces" },
      ],
      otherField: { id: "question_2_other", label: "Signals (Other)" },
    },
    {
      id: "question_3",
      label: "Owner",
      type: "text" as const,
      required: true,
    },
  ];
  const sharedKey = "lane:shared-dedupe";
  const reqA = makeQuestionReq("multi-a", fourFields, respond4, sharedKey);
  const reqASuccessorSameKey = makeQuestionReq("multi-a-next", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);

  const view = render(chat([reqA]));
  const prevBtn = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
  const nextBtn = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
  expect(screen.getByText("1/4")).toBeTruthy();
  expect(screen.getByText("Database")).toBeTruthy();
  expect(screen.queryByText("Cache")).toBeNull();
  expect(prevBtn.disabled).toBe(true);
  expect(nextBtn.disabled).toBe(false);
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

  // Answer Q1, advance to Q2 via Next (focus stays on Next), answer Q2 with Other,
  // press Enter to advance to Q3 (focus moves into Q3 rather than dropping to body).
  fireEvent.click(screen.getByRole("radio", { name: "SQLite" }));
  nextBtn.focus();
  fireEvent.click(nextBtn);
  expect(screen.getByText("2/4")).toBeTruthy();
  expect(nextBtn.isConnected).toBe(true);
  expect(document.activeElement).toBe(nextBtn);

  const cacheOther = screen.getByLabelText("Cache (Other)") as HTMLInputElement;
  cacheOther.focus();
  fireEvent.change(cacheOther, { target: { value: "In-memory" } });
  fireEvent.keyDown(cacheOther, { key: "Enter" });
  expect(screen.getByText("3/4")).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Metrics" }));
  expect(respond4).not.toHaveBeenCalled();

  // Go back to 2/4 and 1/4: Previous keeps focus in middle, then hands off to Next at start boundary.
  prevBtn.focus();
  fireEvent.click(prevBtn);
  expect(screen.getByText("2/4")).toBeTruthy();
  expect(document.activeElement).toBe(prevBtn);
  expect((screen.getByLabelText("Cache (Other)") as HTMLInputElement).value).toBe("In-memory");

  fireEvent.click(prevBtn);
  expect(screen.getByText("1/4")).toBeTruthy();
  expect(prevBtn.disabled).toBe(true);
  expect(document.activeElement).toBe(nextBtn);
  expect(screen.getByRole("radio", { name: "SQLite" }).getAttribute("aria-checked")).toBe("true");

  // Jump forward to 3/4 and 4/4: Next stays mounted (disabled) and hands off focus to Previous.
  fireEvent.click(nextBtn);
  fireEvent.click(nextBtn);
  expect(screen.getByText("3/4")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Traces" }));
  nextBtn.focus();
  fireEvent.click(nextBtn);
  expect(screen.getByText("4/4")).toBeTruthy();
  expect(nextBtn.isConnected).toBe(true);
  expect(nextBtn.disabled).toBe(true);
  expect(document.activeElement).toBe(prevBtn);

  const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "Host" } });
  expect(sendBtn.disabled).toBe(false);
  fireEvent.click(sendBtn);
  expect(respond4).toHaveBeenCalledWith("accept", {
    question_0: "SQLite",
    question_1_other: "In-memory",
    question_2: ["Traces"],
    question_3: "Host",
  });

  // Shrinking fields on the same requestIdentity clamps cleanly from 4/4 to 2/2 and keeps focus inside the card.
  const ownerInput = screen.getByLabelText("Owner") as HTMLInputElement;
  ownerInput.focus();
  const shrunkReqA = makeQuestionReq("multi-a", fourFields.slice(0, 2), respond4, sharedKey);
  view.rerender(chat([shrunkReqA]));
  expect(screen.getByText("2/2")).toBeTruthy();
  expect(screen.getByText("Cache")).toBeTruthy();
  expect(document.activeElement).not.toBe(document.body);

  // Switching to a successor request with the SAME entry.key but a NEW id resets page to 1/2 and clears answers.
  // Also verifies held press on Previous/Next cannot leak across requestIdentity replacement.
  const prevBeforeReplace = screen.getByRole("button", { name: "Previous" });
  fireEvent.pointerDown(prevBeforeReplace);
  fireEvent.mouseDown(prevBeforeReplace);
  view.rerender(chat([reqASuccessorSameKey]));
  expect(screen.getByText("1/2")).toBeTruthy();
  expect(screen.getByText("Database")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("radio", { name: "SQLite" }).getAttribute("aria-checked")).toBe("false");

  // Releasing the stale press onto the new request's Next button must not advance the new request.
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("1/2")).toBeTruthy();

  // Shrinking a 2-question card down to 1 question unmounts the pager without dropping focus to body.
  const nextOnNew = screen.getByRole("button", { name: "Next" });
  nextOnNew.focus();
  view.rerender(chat([makeQuestionReq("multi-a-next", fourFields.slice(0, 1), vi.fn(async () => {}), sharedKey)]));
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  expect(document.activeElement).not.toBe(document.body);

  // Leaving the card preserves user focus outside even when the card later shrinks.
  const outside = document.createElement("button");
  outside.textContent = "Outside";
  document.body.appendChild(outside);
  try {
    view.rerender(chat([makeQuestionReq("multi-a-outside", fourFields, vi.fn(async () => {}), sharedKey)]));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2/4")).toBeTruthy();
    outside.focus();
    expect(document.activeElement).toBe(outside);
    view.rerender(chat([makeQuestionReq("multi-a-outside", fourFields.slice(0, 1), vi.fn(async () => {}), sharedKey)]));
    expect(document.activeElement).toBe(outside);
  } finally {
    outside.remove();
  }

  // Holding Space on the stable Next button while a same-key successor replaces the request
  // (including OS key-repeat events while Space remains held) must not re-arm pressGuard or
  // advance the successor on release.
  const reqHold1 = makeQuestionReq("multi-hold-1", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  const reqHold2 = makeQuestionReq("multi-hold-2", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  view.rerender(chat([reqHold1]));
  const stableNext = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
  stableNext.focus();
  fireEvent.keyDown(stableNext, { key: " ", repeat: false });
  view.rerender(chat([reqHold2]));
  expect(screen.getByRole("button", { name: "Next" })).toBe(stableNext);
  fireEvent.keyDown(stableNext, { key: " ", repeat: true });
  fireEvent.keyUp(stableNext, { key: " " });
  fireEvent.click(stableNext);
  expect(screen.getByText("1/2")).toBeTruthy();

  // A subsequent deliberate press on the successor's Next button advances normally.
  fireEvent.keyDown(stableNext, { key: " ", repeat: false });
  fireEvent.keyUp(stableNext, { key: " " });
  fireEvent.click(stableNext);
  expect(screen.getByText("2/2")).toBeTruthy();

  // Releasing an unrelated modifier, different activation key, or pointer must not
  // retire the held Space witness, even if a macrotask runs before Space is released.
  const reqHold3 = makeQuestionReq("multi-hold-3", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  const reqHold4 = makeQuestionReq("multi-hold-4", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  const reqHold5 = makeQuestionReq("multi-hold-5", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  const reqHold6 = makeQuestionReq("multi-hold-6", fourFields.slice(0, 2), vi.fn(async () => {}), sharedKey);
  view.rerender(chat([reqHold3]));
  expect(screen.getByText("1/2")).toBeTruthy();
  stableNext.focus();
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(stableNext, { key: " ", repeat: false });
    view.rerender(chat([reqHold4]));
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.keyDown(stableNext, { key: "Shift" });
    fireEvent.keyUp(stableNext, { key: "Shift" });
    fireEvent.keyUp(stableNext, { key: "Enter" });
    fireEvent.pointerUp(window);
    act(() => vi.advanceTimersByTime(1));
    fireEvent.keyUp(stableNext, { key: " " });
    fireEvent.click(stableNext);
    expect(screen.getByText("1/2")).toBeTruthy();

    // Conversely, releasing Space must not retire a held pointer press either.
    view.rerender(chat([reqHold5]));
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.pointerDown(stableNext);
    view.rerender(chat([reqHold6]));
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.keyUp(stableNext, { key: " " });
    act(() => vi.advanceTimersByTime(1));
    fireEvent.pointerUp(window);
    fireEvent.click(stableNext);
    expect(screen.getByText("1/2")).toBeTruthy();

    // A matching release without a click retires on the macrotask so the next deliberate click works.
    fireEvent.keyDown(stableNext, { key: " ", repeat: false });
    fireEvent.keyUp(stableNext, { key: " " });
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(stableNext);
    expect(screen.getByText("2/2")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }

  view.unmount();
});
