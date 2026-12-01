// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { FloatingChatWindow } from "@/ui/features/chat/FloatingChatWindow";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { makeConversation } from "./Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));

const authority = { agentId: "a_claude_1", sessionId: "s_claude_1" };
const gateway = "http://127.0.0.1:4100";
const disposers: Array<() => void> = [];

function savedHookEvent(
  revision: number,
  document: { kind: string; data: Record<string, unknown> },
  when = 0,
) {
  const id = `nexus-hook:v1:${revision}`;
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    text: `Saved evidence · ${document.kind}`,
    tool: null,
    evidence: {
      binding: { gateway, ...authority },
      recordingId: "rec-claude",
      nativeVersion: { fileIdentity: "file-claude", branchId: "main", revision: 100 },
      kind: document.kind,
      label: "agent hook observation; Core storage and outcome not inferred",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `hook_${revision}`,
          payload: {
            version: 1,
            binding: { gateway, ...authority },
            event: { document },
          },
        },
      },
    },
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

it("T-659: maximized corner FloatingChatWindow renders a multi-line unkeyed Claude Markdown table as a single table in one assistant turn", async () => {
  const savedEvents = [
    savedHookEvent(
      1,
      {
        kind: "user_input",
        data: { clientMessageId: "u-who", text: "Who is on what right now?" },
      },
      10,
    ),
    savedHookEvent(
      2,
      {
        kind: "text",
        data: { text: "Here's who's on what right now:\n\n| Agent | Working on |\n" },
      },
      11,
    ),
    savedHookEvent(3, { kind: "text", data: { text: "|---|---|\n" } }, 12),
    savedHookEvent(
      4,
      { kind: "text", data: { text: "| **@vega** | Unkeyed text coalescing |\n" } },
      13,
    ),
    savedHookEvent(
      5,
      { kind: "text", data: { text: "| **@nel** | Review and integration |\n" } },
      14,
    ),
    savedHookEvent(6, { kind: "turn_end", data: { reason: "completed" } }, 15),
  ];

  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: gateway,
            recordingMode: "gateway",
          };
        }
        if (verb === "members") {
          return {
            members: [
              {
                name: "trisha",
                ...authority,
                agent: "claude",
                presence: "online",
              },
            ],
          };
        }
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "queue_snapshot") {
          return { sessionId: authority.sessionId, commands: [] };
        }
        if (verb === "observe_tail") {
          return { live: true, turnActive: false, events: [] };
        }
        if (verb === "session_transcript") {
          return {
            events: savedEvents,
            head: { root_id: "file-claude", revision: savedEvents.length },
            cursors: { before: null, after: null },
            has_before: false,
            has_after: false,
          };
        }
        if (verb === "submission_recovery") {
          return {
            sessionId: authority.sessionId,
            sourceGeneration: "g",
            entries: [],
            dismissed: [],
          };
        }
        if (verb === "history") return { messages: [] };
        return {};
      }),
    },
    events: { on: () => () => {} },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);

  const surface: SurfaceInstance = {
    id: "floating-last-chat:trisha",
    kind: "extension",
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-conversation",
    presentation: "chat",
    title: "trisha",
    closePolicy: "close-leaf",
    params: { mode: "session", target: "trisha", ...authority },
    regionAffinity: "main",
  };

  const { container } = render(
    <FloatingChatWindow
      compact
      initialPlacement="corner"
      surfaceTarget={{
        key: "lens.nexus:nexus-conversation:trisha",
        title: "trisha",
        subtitle: "Nexus",
        surface,
      }}
      renderSurface={(s) => (
        <Conversation params={s.params ?? {}} active={false} updateParams={() => {}} />
      )}
      onClose={vi.fn()}
      onDockRight={vi.fn()}
      onPromote={vi.fn()}
    />,
  );
  await act(async () => {});

  const card = screen.getByTestId("floating-chat-window");
  expect(card.getAttribute("data-compact")).toBe("true");

  fireEvent.click(screen.getByLabelText("Maximize floating chat"));
  expect(card.getAttribute("data-maximized")).toBe("true");

  await waitFor(() => {
    expect(container.querySelectorAll("table")).toHaveLength(1);
  });
  const tables = container.querySelectorAll("table");

  const headerCells = [...tables[0]!.querySelectorAll("thead th")].map((th) =>
    th.textContent?.trim(),
  );
  expect(headerCells).toEqual(["Agent", "Working on"]);

  const bodyCells = [...tables[0]!.querySelectorAll("tbody td")].map((td) =>
    td.textContent?.trim(),
  );
  expect(bodyCells).toEqual([
    "@vega",
    "Unkeyed text coalescing",
    "@nel",
    "Review and integration",
  ]);

  const assistantTurns = container.querySelectorAll(".lens-chat-turn-assistant");
  expect(assistantTurns).toHaveLength(1);
  expect(
    container.querySelectorAll('.lens-chat-turn-assistant button[title="Copy message"]'),
  ).toHaveLength(1);
  expect(container.textContent).not.toContain("|---|---|");
});
