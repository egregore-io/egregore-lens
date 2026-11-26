// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ingestControlRequest } from "@/stores/controlRequests/controlRequests";
import { ChatContractProvider } from "./chatContractContext";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import type {
  ControlRequestContract,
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
  const r1: ControlRequestContract = {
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
  const r2: ControlRequestContract = {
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
  const mouseView = render(chat([r1, r2]));
  const mouseBtn1 = screen.getByRole("button", { name: "Allow once" });
  mouseBtn1.focus();
  fireEvent.pointerDown(mouseBtn1);
  fireEvent.mouseDown(mouseBtn1);
  mouseView.rerender(chat([r2]));
  const mouseBtn2 = screen.getByRole("button", { name: "Allow once" });
  expect(mouseBtn1.isConnected).toBe(false);
  expect(mouseBtn2).not.toBe(mouseBtn1);
  expect(document.activeElement).not.toBe(mouseBtn2);
  fireEvent.pointerUp(mouseBtn2);
  fireEvent.mouseUp(mouseBtn2);
  fireEvent.click(mouseBtn2);
  expect(r1.respond).not.toHaveBeenCalled();
  expect(r2.respond).not.toHaveBeenCalled();
  // Fresh activation on r2 must still succeed.
  fireEvent.pointerDown(mouseBtn2);
  fireEvent.mouseDown(mouseBtn2);
  fireEvent.pointerUp(mouseBtn2);
  fireEvent.mouseUp(mouseBtn2);
  fireEvent.click(mouseBtn2);
  expect(r2.respond).toHaveBeenCalledTimes(1);
  expect(r2.respond).toHaveBeenCalledWith("once");
  mouseView.unmount();

  // Keyboard Space press-and-hold race: hold Space on focused r1, r1 settles, r2 swaps in, Space releases.
  const r3: ControlRequestContract = { ...r1, id: "r3", key: "lane:r3", respond: vi.fn(async () => {}) };
  const r4: ControlRequestContract = { ...r2, id: "r4", key: "lane:r4", respond: vi.fn(async () => {}) };
  const keyView = render(chat([r3, r4]));
  const keyBtn1 = screen.getByRole("button", { name: "Allow once" });
  keyBtn1.focus();
  fireEvent.keyDown(keyBtn1, { key: " " });
  keyView.rerender(chat([r4]));
  const keyBtn2 = screen.getByRole("button", { name: "Allow once" });
  expect(keyBtn1.isConnected).toBe(false);
  expect(keyBtn2).not.toBe(keyBtn1);
  expect(document.activeElement).not.toBe(keyBtn2);
  fireEvent.keyUp(keyBtn2, { key: " " });
  fireEvent.click(keyBtn2);
  expect(r3.respond).not.toHaveBeenCalled();
  expect(r4.respond).not.toHaveBeenCalled();
  // Fresh activation on r4 must still succeed.
  fireEvent.keyDown(keyBtn2, { key: " " });
  fireEvent.keyUp(keyBtn2, { key: " " });
  fireEvent.click(keyBtn2);
  expect(r4.respond).toHaveBeenCalledTimes(1);
  expect(r4.respond).toHaveBeenCalledWith("once");
});

it("renders mock-up v2 permission bar: countdown, pager, expandable details, and unfocused 1-4 shortcuts", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-11-26T12:00:00Z"));
    const now = Date.now();
    const r1: ControlRequestContract = {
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
    const r2: ControlRequestContract = {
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

    render(chat([r1, r2], false, null, <textarea aria-label="Message Von" />));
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
    expect(r1.respond).not.toHaveBeenCalled();

    // Queue pager inspects second request (with diff lines), then shortcut "2" answers when unfocused.
    fireEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(screen.getByText("2/2")).toBeTruthy();
    expect(screen.getByText("Edit: Update agy delivery")).toBeTruthy();
    expect(screen.getByText("crates/daemon/src/delivery/agy.rs")).toBeTruthy();
    textarea.blur();
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { key: "2" });
    expect(r2.respond).toHaveBeenCalledWith("deny");
    expect(r1.respond).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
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
