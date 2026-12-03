// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import {
  NEXUS_RECORDING_EVIDENCE_KIND,
  NEXUS_RECORDING_EVIDENCE_RUN_KIND,
  RecordingEvidenceRun,
  RecordingEvidenceTurn,
} from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const authority = { agentId: "agent", sessionId: "session" };
const evidence = {
  binding: { gateway: "http://gateway", ...authority }, recordingId: "recording",
  nativeVersion: { fileIdentity: "file", branchId: "main", revision: 1 },
  kind: "text", label: "source observation",
  entry: { revision: 1, ordinal: 0, branch_id: "main", record: { record_id: "saved", payload: "saved text" } },
};
const saved = { id: "saved", role: "evidence", when: 1, text: "Saved evidence · text", evidence };
const live = [
  { id: "first", role: "agent", when: 2, text: "first live reply" },
  { id: "second", role: "agent", when: 3, text: "second live reply" },
];
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_RUN_KIND, RecordingEvidenceRun));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function mount(options: {
  mode?: "session" | "thread" | "dm";
  live?: typeof live;
  warning?: string;
  historyError?: string;
} = {}) {
  const ctx = {
    backend: { invoke: vi.fn(async (verb: string) => {
      if (verb === "status") return { configured: true, connected: true, writeAuthenticated: true,
        gatewayUrl: "http://gateway", recordingMode: "gateway" };
      if (verb === "members") return { members: [{ name: "one", ...authority, agent: "claude", presence: "online" }] };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: options.live ?? live, turnActive: false };
      if (verb === "session_transcript") {
        if (options.historyError) throw new Error(options.historyError);
        return { events: [saved], recording_warning: options.warning ?? null };
      }
      if (verb === "history") return { messages: [] };
      return {};
    }) },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(<Conversation params={{ mode: options.mode ?? "session", target: "one", ...authority }}
    active updateParams={() => {}} />);
  await act(async () => {});
  return { ui, view };
}

it("shows live rows, keeps saved records out of the chat, and has no session-level Live view label", async () => {
  const { ui } = await mount();
  expect(screen.queryByText("Live view")).toBeNull();
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(screen.getByText("first live reply")).toBeTruthy();
  expect(screen.getByText("second live reply")).toBeTruthy();
  // Saved recording records are not drawn in the chat: no run line, no evidence (e729884e).
  expect(ui.sessionConversationRows("one", undefined, authority).some(row => row.evidence)).toBe(true);
  expect(screen.queryByRole("button", { name: /saved record/ })).toBeNull();
  expect(screen.queryByRole("region", { name: "Saved source evidence" })).toBeNull();
  expect(screen.queryByText(/Saved evidence/)).toBeNull();
  act(() => ui.sessionStream.apply({ session: ui.sessionLaneKey("one", authority), op: "upsert",
    row: { id: "third", role: "agent", when: 4, text: "third live reply" } }));
  expect(screen.getByText("third live reply")).toBeTruthy();
  expect(screen.queryByText(/Live view/)).toBeNull();
});

it("leaves an evidence-only session unlabelled as live and draws no saved records", async () => {
  const { ui } = await mount({ live: [] });
  expect(ui.sessionConversationRows("one", undefined, authority).some(row => row.evidence)).toBe(true);
  expect(screen.queryByRole("button", { name: /saved record/ })).toBeNull();
  expect(screen.queryByText(/Saved evidence/)).toBeNull();
  expect(screen.queryByText("Live view")).toBeNull();
});

it.each(["thread", "dm"] as const)("does not add a session indicator to %s conversations", async mode => {
  await mount({ mode });
  expect(screen.queryByText("Live view")).toBeNull();
});

it("keeps a real recording warning visible with live content", async () => {
  await mount({ warning: "Gateway recording gap: source_gap" });
  expect(screen.getByTestId("recording-warning-banner").textContent).toContain("Gateway recording gap: source_gap");
  expect(screen.getByText("first live reply")).toBeTruthy();
  expect(screen.queryByText("Live view")).toBeNull();
});

it("keeps a history failure visible while live content remains available", async () => {
  await mount({ historyError: "Gateway recording unavailable" });
  expect(screen.getByText("Could not load history for one")).toBeTruthy();
  expect(screen.getByText("Gateway recording unavailable")).toBeTruthy();
  expect(screen.getByText("first live reply")).toBeTruthy();
  expect(screen.queryByText("Live view")).toBeNull();
});
