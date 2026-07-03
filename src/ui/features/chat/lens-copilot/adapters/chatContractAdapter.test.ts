import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatStreamRow, ToolCallChip } from "@/lib/types";
import { buildChatContract, createUnavailableChatAddOns } from "@/ui/workbench/contracts";
import { chatContractToViewModel } from "./chatContractAdapter";
import { createStaticLensCopilotContract } from "../fixtures/staticContract";

const message: ChatMessage & { kind: "message" } = {
  id: "m1",
  kind: "message",
  role: "assistant",
  content: "hello",
  timestamp: 100,
};
const rows: ChatStreamRow[] = [message];
const toolCall: ToolCallChip = {
  id: "tool-1",
  kind: "tool_call",
  name: "shell",
  params: { command: "pwd" },
  status: "running",
  timestamp: 101,
};

describe("chatContractToViewModel", () => {
  it("projects core transcript and lifecycle fields", () => {
    const contract = buildChatContract({
      core: {
        identity: {
          chatId: "chat-1",
          scope: "primary",
          sessionId: "session-1",
          surfaceId: "surface-1",
        },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "current_surface",
          viewport: null,
          messages: [message],
          rows,
          toolCalls: [toolCall],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          draft: "draft",
          readonly: false,
          submit() {},
        },
        lifecycle: {
          status: "running",
          ready: true,
          inFlight: true,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: createUnavailableChatAddOns("test"),
    });

    const vm = chatContractToViewModel(contract);

    expect(vm.chatId).toBe("chat-1");
    expect(vm.sessionId).toBe("session-1");
    expect(vm.surfaceId).toBe("surface-1");
    expect(vm.rows).toBe(rows);
    expect(vm.messages).toEqual([message]);
    expect(vm.toolCalls).toEqual([toolCall]);
    expect(vm.inFlight).toBe(true);
    expect(vm.draft).toBe("draft");
  });

  it("submits text through composer.submit with the active mode", async () => {
    const submitted: unknown[] = [];
    const contract = buildChatContract({
      core: {
        identity: { chatId: "chat-1", scope: "primary", sessionId: "s1" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "current_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit(input) {
            submitted.push(input);
          },
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: false,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: createUnavailableChatAddOns("test"),
    });

    await chatContractToViewModel(contract).submitText("hello");

    expect(submitted).toEqual([{ text: "hello", mode: "stream" }]);
  });

  it("projects the effective active provider and forwards submitText attachments", async () => {
    const submitted: unknown[] = [];
    const contract = buildChatContract({
      core: {
        identity: { chatId: "chat-1", scope: "primary", sessionId: "s1" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "current_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit(input) {
            submitted.push(input);
          },
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: false,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        ...createUnavailableChatAddOns("test"),
        profile: {
          available: true,
          activeModel: {
            provider: "opencode:claude-haiku-4-5",
            reasoningEffort: "auto",
          },
          activeProfile: null,
          apiMode: "stream",
          refreshProfiles() {},
          setApiMode() {},
          setModel() {},
          switchProfile() {},
        },
      },
    });
    const attachment = {
      path: "/tmp/image.jpg",
      media_kind: "image" as const,
      mime_type: "image/jpeg",
      label: "image.jpg",
    };

    const vm = chatContractToViewModel(contract);
    await vm.submitText("hello", [attachment]);

    expect(vm.activeProvider).toBe("opencode:claude-haiku-4-5");
    expect(submitted).toEqual([
      {
        text: "hello",
        mode: "stream",
        attachments: [attachment],
      },
    ]);
  });
});

describe("presentation-driven row derivation", () => {
  it('presentation:"thread" derives channel_message for plain message rows only', () => {
    const contract = createStaticLensCopilotContract();
    contract.core.identity.presentation = "thread";
    contract.core.transcript.rows = [
      { id: "m1", kind: "message", role: "assistant", content: "hi",
        timestamp: 1 },
      { id: "m2", kind: "message", role: "user", content: "yo", timestamp: 2,
        renderKind: "internal_thought" },
    ] as typeof contract.core.transcript.rows;
    const viewModel = chatContractToViewModel(contract);
    expect(viewModel.rows[0]).toMatchObject({ renderKind: "channel_message" });
    // explicit renderKind always wins over derivation
    expect(viewModel.rows[1]).toMatchObject({ renderKind: "internal_thought" });
  });

  it("absent presentation leaves rows untouched (1:1 zero-regression)", () => {
    const contract = createStaticLensCopilotContract();
    const viewModel = chatContractToViewModel(contract);
    expect(
      viewModel.rows.every((row) => !("renderKind" in row) || !row.renderKind),
    ).toBe(true);
  });
});
