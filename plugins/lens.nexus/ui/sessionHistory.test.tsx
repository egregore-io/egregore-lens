// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { chatContractToViewModel } from "@/ui/features/chat/lens-copilot/adapters/chatContractAdapter";
import { LensMessageView } from "@/ui/features/chat/lens-copilot/components/LensMessageView";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import {
  buildNexusSessionHistoryAddOn,
  resolveSessionHistoryCapabilities,
} from "./sessionHistory";

const ROWS: NexusConversationRow[] = [
  {
    key: "k_1",
    messageId: "m_1",
    nativeMessageId: "uuid-claude-u1",
    nativeTurnId: "turn_1",
    author: "supervisor",
    authorKind: "human",
    sessionId: "s_orig",
    when: 1000,
    body: "first prompt",
    mine: true,
  },
  {
    key: "k_2",
    messageId: "m_2",
    nativeMessageId: "uuid-claude-a1",
    nativeTurnId: "turn_1",
    author: "claude",
    authorKind: "agent",
    sessionId: "s_orig",
    when: 2000,
    body: "first reply",
    mine: false,
  },
  {
    key: "k_3",
    messageId: "nexus-occurrence:v1:synthetic",
    author: "supervisor",
    authorKind: "human",
    sessionId: "s_orig",
    when: 3000,
    body: "second prompt",
    mine: true,
  },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Nexus session history add-on", () => {
  it("enables both branch and rewind for claude/codex/opencode and invokes RPCs", async () => {
    const invokeFork = vi.fn(async () => ({
      sessionId: "s_fork_1",
      agentId: "a_fork_1",
      agentName: "claude-fork-1",
      parentSessionId: "s_orig",
      forkKind: "fork",
      harness: "claude",
      originalPreserved: true,
      inPlace: false,
    }));
    const invokeRewind = vi.fn(async () => ({
      sessionId: "s_rewind_1",
      agentId: "a_rewind_1",
      agentName: "claude-rewind-1",
      parentSessionId: "s_orig",
      forkKind: "rewind",
      harness: "claude",
      originalPreserved: true,
      inPlace: false,
    }));

    const caps = resolveSessionHistoryCapabilities(null, "claude", "headed");
    const history = buildNexusSessionHistoryAddOn({
      offered: true,
      capabilities: caps,
      rows: ROWS,
      invokeFork,
      invokeRewind,
    });
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "claude",
      operatorName: "supervisor",
      rows: ROWS,
      inFlight: false,
      history,
      onSubmit: async () => {},
    });

    const vm = chatContractToViewModel(contract);
    expect(vm.canBranch).toBe(true);
    expect(vm.canRewind).toBe(true);

    const snapshots = await vm.listRewindSnapshots();
    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]?.id).toBe("m_1");
    expect(snapshots[0]?.turn_id).toBe("turn_1");

    await vm.branchFromMessage(1, "m_2");
    expect(invokeFork).toHaveBeenCalledWith({
      messageId: "m_2",
      messageOrdinal: 1,
      nativeMessageId: "uuid-claude-a1",
      nativeTurnId: "turn_1",
      mode: "at",
    });

    // Synthetic occurrence IDs must NOT be forwarded as nativeMessageId.
    await vm.branchFromMessage(2, "nexus-occurrence:v1:synthetic");
    expect(invokeFork).toHaveBeenLastCalledWith({
      messageId: "nexus-occurrence:v1:synthetic",
      messageOrdinal: 2,
      mode: "at",
    });

    await vm.undoFromMessage(1);
    expect(invokeRewind).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "m_2",
        messageOrdinal: 1,
        nativeMessageId: "uuid-claude-a1",
        nativeTurnId: "turn_1",
        targetPromptText: "first prompt",
        stepsFromNewest: 1,
        contextOnly: true,
      }),
    );
  });

  it("disables branch with Antigravity reason while keeping rewind enabled for headed agy", async () => {
    const invokeFork = vi.fn();
    const invokeRewind = vi.fn(async () => ({
      sessionId: "s_agy",
      agentId: "a_agy",
      agentName: "agy",
      parentSessionId: "s_agy",
      forkKind: "rewind",
      harness: "agy",
      originalPreserved: true,
      inPlace: true,
    }));

    const caps = resolveSessionHistoryCapabilities(null, "agy", "headed");
    const history = buildNexusSessionHistoryAddOn({
      offered: true,
      capabilities: caps,
      rows: ROWS,
      invokeFork,
      invokeRewind,
    });
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "agy",
      operatorName: "supervisor",
      rows: ROWS,
      inFlight: false,
      history,
      onSubmit: async () => {},
    });

    const vm = chatContractToViewModel(contract);
    expect(vm.canBranch).toBe(false);
    expect(vm.branchDisabledReason).toContain("Antigravity");
    expect(vm.canRewind).toBe(true);

    await expect(vm.branchFromMessage(0, "m_1")).rejects.toThrow("Antigravity");
    expect(invokeFork).not.toHaveBeenCalled();

    await vm.undoFromMessage(0);
    expect(invokeRewind).toHaveBeenCalledTimes(1);
  });

  it("disables both actions with explicit reason for unsupported harnesses", () => {
    const caps = resolveSessionHistoryCapabilities(null, "hermes", "headless");
    const history = buildNexusSessionHistoryAddOn({
      offered: true,
      capabilities: caps,
      rows: ROWS,
      invokeFork: vi.fn(),
      invokeRewind: vi.fn(),
    });
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "hermes",
      operatorName: "supervisor",
      rows: ROWS,
      inFlight: false,
      history,
      onSubmit: async () => {},
    });

    const vm = chatContractToViewModel(contract);
    expect(vm.canBranch).toBe(false);
    expect(vm.canRewind).toBe(false);
    expect(vm.branchDisabledReason).toContain("doesn't support history actions");
    expect(vm.rewindDisabledReason).toContain("doesn't support history actions");
  });

  it("is drawn but disabled while Lens does not offer it, whatever Nexus says it can do", async () => {
    const invokeFork = vi.fn();
    const invokeRewind = vi.fn();
    const history = buildNexusSessionHistoryAddOn({
      capabilities: resolveSessionHistoryCapabilities({
        canFork: true, canRewind: true, forkReason: null, rewindReason: null,
        restoresFiles: false, granularity: "turn", rewindInPlace: false,
      }, "claude", "headed"),
      rows: ROWS,
      invokeFork,
      invokeRewind,
    });
    const vm = chatContractToViewModel(buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "claude",
      operatorName: "supervisor",
      rows: ROWS,
      inFlight: false,
      history,
      onSubmit: async () => {},
    }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    render(<LensMessageView viewModel={vm} />);
    for (const name of ["Undo this turn", "Branch conversation from here", "Edit message"]) {
      const buttons = screen.getAllByRole("button", { name });
      for (const button of buttons) {
        expect((button as HTMLButtonElement).disabled).toBe(true);
        expect(button.title).toBe("Coming in a later version");
        fireEvent.click(button);
      }
    }
    await expect(vm.branchFromMessage(1, "m_2")).rejects.toThrow("Coming in a later version");
    await expect(vm.editMessage(0, "m_1", "another first prompt")).rejects.toThrow("Coming in a later version");
    expect(invokeFork).not.toHaveBeenCalled();
    expect(invokeRewind).not.toHaveBeenCalled();
  });
});
