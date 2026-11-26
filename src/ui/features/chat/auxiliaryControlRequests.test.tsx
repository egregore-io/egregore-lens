// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ingestControlRequest } from "@/stores/controlRequests/controlRequests";
import { ChatContractProvider } from "./chatContractContext";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import type { ControlRequestContract } from "@/ui/workbench/contracts";

const { nativeResponse, readNativeChat } = vi.hoisted(() => ({
  nativeResponse: vi.fn(async () => ({ success: true })),
  readNativeChat: vi.fn(() => ({ sessionId: "native", pendingMessages: [], toolCalls: [], inFlight: false })),
}));
vi.mock("@/runtime", () => ({ useLensRuntime: () => ({ chat: { respondControl: nativeResponse } }) }));
vi.mock("@/stores/session/sessions", () => ({ useChatPort: readNativeChat }));
vi.mock("@/stores/ai/scaffolds", () => ({ useScaffoldPort: () => ({ getScaffold: () => undefined }) }));
vi.mock("./composer/ProjectScopeBar", () => ({ ProjectScopeBar: () => null }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function chat(requests: ControlRequestContract[], native = false) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "chat", scope: "primary", sessionId: native ? "native" : "plugin" },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
    addOns: { controlRequests: { requests }, ...(native ? { queue: { pendingMessages: [] } } : {}) },
  });
  return <ChatContractProvider contract={contract}><AuxiliaryChatBar /></ChatContractProvider>;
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
