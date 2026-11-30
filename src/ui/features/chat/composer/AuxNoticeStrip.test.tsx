// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
  type ControlRequestSettledNotice,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { AuxNoticeStrip, type AuxNoticeStripTone } from "./AuxNoticeStrip";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => null,
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi
      .fn()
      .mockResolvedValue({ available: false, buckets: [] }),
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: null,
    activeSessionMeta: null,
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    snapshot: null,
    toolCalls: [],
  }),
}));

vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(),
}));

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({ openSurface: vi.fn() }),
}));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeContract(options: {
  settledNotice?: ControlRequestSettledNotice | null;
  planMode?: boolean;
} = {}): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: {
        chatId: "notice-strip-test",
        scope: "primary",
        sessionId: "sess-notice",
      },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        placeholder: "Type a message",
        readonly: false,
        submit: vi.fn(),
      },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: false,
        ready: true,
        status: "ready",
      },
    },
    addOns: {
      ...unavailable,
      ...(options.settledNotice
        ? {
            controlRequests: {
              available: true,
              requests: [],
              settledNotice: options.settledNotice,
            },
          }
        : {}),
      ...(options.planMode
        ? {
            profile: {
              available: true,
              activeModel: {
                provider: "openai",
                reasoningEffort: "medium",
              },
              activeProfile: null,
              apiMode: "stream",
              refreshProfiles: vi.fn(),
              setApiMode: vi.fn(),
              setModel: vi.fn(),
              switchProfile: vi.fn(),
              modelOptions: {
                controls: [
                  {
                    id: "mode",
                    label: "Mode",
                    current: "plan",
                    select: vi.fn(),
                    choices: [
                      { id: "default", label: "Default" },
                      { id: "plan", label: "Plan" },
                    ],
                  },
                ],
              },
            },
          }
        : {}),
    },
  });
}

describe("AuxNoticeStrip", () => {
  it.each<AuxNoticeStripTone>(["neutral", "accent", "good", "warn", "danger"])(
    "renders tone=%s with icon, label, detail, action, and pass-through attributes",
    (tone) => {
      const onAction = vi.fn();
      render(
        <AuxNoticeStrip
          tone={tone}
          data-testid={`strip-${tone}`}
          title={`Title ${tone}`}
          icon={<span data-testid={`icon-${tone}`}>*</span>}
          label={`Label ${tone}`}
          detail={`Detail ${tone}`}
          action={
            <button type="button" onClick={onAction}>
              Action {tone}
            </button>
          }
        />,
      );

      const strip = screen.getByTestId(`strip-${tone}`);
      expect(strip.getAttribute("data-aux-notice-strip")).toBe("");
      expect(strip.getAttribute("data-tone")).toBe(tone);
      expect(strip.getAttribute("role")).toBe("status");
      expect(strip.getAttribute("title")).toBe(`Title ${tone}`);
      expect(screen.getByTestId(`icon-${tone}`)).toBeTruthy();
      expect(screen.getByText(`Label ${tone}`)).toBeTruthy();
      expect(screen.getByText(`Detail ${tone}`)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: `Action ${tone}` }));
      expect(onAction).toHaveBeenCalledTimes(1);
    },
  );

  it("backs PlanModeBar in ComposerInput", () => {
    render(
      <ChatContractProvider contract={makeContract({ planMode: true })}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const bar = screen.getByTestId("composer-plan-bar");
    expect(bar.hasAttribute("data-aux-notice-strip")).toBe(true);
    expect(bar.getAttribute("data-tone")).toBe("neutral");
    expect(bar.getAttribute("role")).toBe("status");
    expect(bar.textContent).toContain("Plan mode");
    expect(bar.textContent).toContain("Plans only, changes nothing");
    expect(screen.getByRole("button", { name: "Exit" })).toBeTruthy();
  });

  it("backs SettledControlRequestRow in AuxiliaryChatBar with tone mapping", () => {
    const cases: Array<{
      notice: ControlRequestSettledNotice;
      expectedTone: AuxNoticeStripTone;
    }> = [
      {
        notice: {
          key: "s1",
          state: "lens",
          summary: "Answered in Lens",
          detail: "Run tests",
          settledAtMs: 1,
        },
        expectedTone: "good",
      },
      {
        notice: {
          key: "s2",
          state: "unknown",
          summary: "Outcome unknown",
          detail: "Check the terminal",
          settledAtMs: 2,
        },
        expectedTone: "warn",
      },
      {
        notice: {
          key: "s3",
          state: "tui",
          summary: "Answered",
          detail: "Edit file",
          settledAtMs: 3,
        },
        expectedTone: "neutral",
      },
    ];

    for (const { notice, expectedTone } of cases) {
      const { container, unmount } = render(
        <ChatContractProvider contract={makeContract({ settledNotice: notice })}>
          <AuxiliaryChatBar />
        </ChatContractProvider>,
      );

      const strip = container.querySelector("[data-aux-notice-strip]");
      expect(strip).not.toBeNull();
      expect(strip?.getAttribute("data-tone")).toBe(expectedTone);
      expect(strip?.getAttribute("data-settled-state")).toBe(notice.state);
      expect(strip?.getAttribute("role")).toBe("status");
      expect(strip?.textContent).toContain(notice.summary);
      unmount();
    }
  });
});
