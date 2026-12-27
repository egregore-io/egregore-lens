// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { LensMessageView } from "@/ui/features/chat/lens-copilot/components/LensMessageView";
import type { LensChatViewModel } from "@/ui/features/chat/lens-copilot/adapters/chatContractAdapter";
import type { ChatMessage } from "@/lib/types";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

function makeViewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  const messages: ChatMessage[] = overrides.messages ?? [
    {
      id: "bridge:step:main:st_1",
      role: "assistant",
      content: "Truncated beginning...",
      timestamp: 1000,
      metadata: {
        source: "nexus",
        markdownSettled: true,
        bridgeTruncated: true,
        bridgeBlockId: "m_1:0",
        bridgeFullBytes: 120_000,
      },
    },
  ];
  return {
    bootError: null,
    canBranch: false,
    canRewind: false,
    chatId: "session:worker",
    draft: "",
    inFlight: false,
    messages,
    ready: true,
    readonly: false,
    rows: messages.map((m) => ({ ...m, kind: "message" as const })),
    sessionId: "s_worker",
    suggestions: [],
    toolCalls: [],
    branchFromMessage: vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}),
    inspectAuxiliary: vi.fn(async () => {}),
    listRewindSnapshots: vi.fn(async () => []),
    submit: vi.fn(),
    submitText: vi.fn(),
    undoFromMessage: vi.fn(async () => {}),
    stop: vi.fn(),
    ...overrides,
  };
}

describe("bridge history UI controls", () => {
  it("renders Show all for a truncated block, surfaces failure inline, and expands on retry", async () => {
    let attempt = 0;
    let expanded = false;
    const loadFullBlock = vi.fn(async (blockId: string) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("bridge busy");
      }
      if (blockId === "m_1:0") {
        expanded = true;
        return true;
      }
      return false;
    });

    const buildVm = () =>
      makeViewModel({
        loadFullBlock,
        messages: [
          {
            id: "bridge:step:main:st_1",
            role: "assistant",
            content: expanded ? "Full untruncated message body." : "Truncated beginning...",
            timestamp: 1000,
            metadata: {
              source: "nexus",
              markdownSettled: true,
              ...(expanded ? {} : { bridgeTruncated: true, bridgeBlockId: "m_1:0" }),
            },
          },
        ],
      });

    const view = render(<LensMessageView viewModel={buildVm()} />);
    const showAllBtn = screen.getByRole("button", { name: "Show all" });
    expect(showAllBtn).toBeTruthy();

    // First attempt fails -> inline error shown and button switches to Try again.
    fireEvent.click(showAllBtn);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("bridge busy");
    });
    expect(loadFullBlock).toHaveBeenCalledWith("m_1:0");

    // Second attempt succeeds -> rerender with expanded content removes the button.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(loadFullBlock).toHaveBeenCalledTimes(2);
    });
    view.rerender(<LensMessageView viewModel={buildVm()} />);
    expect(screen.getByText("Full untruncated message body.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows earlier-page load failure at the top with Try again and does not auto-fill while failed", async () => {
    const loadBefore = vi.fn(async () => {});
    const retryLoadBefore = vi.fn(async () => {});

    render(
      <LensMessageView
        viewModel={makeViewModel({
          messages: [
            {
              id: "bridge:step:main:st_2",
              role: "assistant",
              content: "Latest saved turn",
              timestamp: 2000,
              metadata: { source: "nexus", markdownSettled: true },
            },
          ],
          pagination: {
            hasBefore: true,
            canAutoFillBefore: false,
            loadingBefore: false,
            loadBefore,
            loadBeforeError: "Could not load earlier messages (busy).",
            retryLoadBefore,
          },
        })}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not load earlier messages (busy).");
    expect(loadBefore).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retryLoadBefore).toHaveBeenCalledTimes(1);
    expect(loadBefore).not.toHaveBeenCalled();
  });
});
