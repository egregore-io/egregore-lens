// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
  type ControlRequestContract,
} from "@/ui/workbench/contracts";

const mockState = vi.hoisted(() => ({
  contract: null as ChatContract | null,
  runtime: {
    projects: { get: vi.fn(async () => ({ sessions: [] })) },
    events: { subscribe: vi.fn(async () => () => {}) },
    providers: { list: vi.fn(async () => ({ groups: [] })) },
  },
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => mockState.runtime,
  useLensRuntimeOptional: () => mockState.runtime,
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
    stop: vi.fn(),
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

vi.mock("@/stores/session/chatPanes/useEgregoreSessionChatPane", () => ({
  useEgregoreSessionChatPane: () => mockState.contract!,
}));

vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));

vi.mock("./lens-copilot", () => ({
  LensChatHistory: () => <div data-testid="mock-history" />,
}));

import { FloatingChatWindow } from "./FloatingChatWindow";

function makeFloatingContract(options: {
  inFlight?: boolean;
  stop?: () => Promise<void> | void;
  requests?: ControlRequestContract[];
  pendingContent?: string[];
  cancelQueuedMessage?: (id: string) => Promise<void> | void;
  planMode?: boolean;
} = {}): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: {
        chatId: "egregore.session:sess-float",
        scope: "secondary",
        sessionId: "sess-float",
        surfaceId: "floating-chat:sess-float",
      },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "activity_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: vi.fn(),
        stop: options.stop,
      },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: Boolean(options.inFlight),
        ready: true,
        status: options.inFlight ? "running" : "ready",
      },
    },
    addOns: {
      ...unavailable,
      ...(options.requests
        ? {
            controlRequests: {
              available: true,
              requests: options.requests,
            },
          }
        : {}),
      ...(options.pendingContent
        ? {
            queue: {
              available: true,
              authority: "runtime",
              redirectMode: "native_steer",
              pendingMessages: options.pendingContent.map((content, index) => ({
                id: `q-${index + 1}`,
                content,
                timestamp: Date.now() + index,
                state: "queued",
              })),
              cancelQueuedMessage: options.cancelQueuedMessage,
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

const TARGET = {
  id: "sess-float",
  kind: "last-chat" as const,
  profileName: "Default",
  projectId: null,
  projectName: null,
  provider: "openai",
  running: false,
  title: "Floating session",
};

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
  mockState.contract = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("FloatingChatWindow wrapped in AuxiliaryChatBar", () => {
  it("renders ComposerInput slim inside AuxiliaryChatBar with control requests and pending queues", () => {
    const respond = vi.fn(async () => {});
    const cancelQueuedMessage = vi.fn(async () => {});
    mockState.contract = makeFloatingContract({
      requests: [
        {
          id: "req-1",
          key: "perm:req-1",
          purpose: "permission",
          targetId: null,
          sessionId: "sess-float",
          audience: "user",
          instructions: "Approve command",
          allowedActions: ["allow", "deny"],
          metadata: {},
          placement: "dock",
          resolution: null,
          presentation: {
            kind: "permission",
            kicker: "Permission",
            title: "Run git status",
            actionLabels: { allow: "Allow once", deny: "Deny" },
            actionTones: { allow: "primary", deny: "danger" },
          },
          respond,
        },
      ],
      pendingContent: ["Follow up after tests"],
      cancelQueuedMessage,
      planMode: true,
    });

    const { container } = render(
      <FloatingChatWindow
        target={TARGET}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    const auxbar = container.querySelector(
      ".lens-composer-auxbar.lens-floating-chat-auxbar",
    );
    expect(auxbar).not.toBeNull();
    expect(auxbar?.querySelector("textarea")).not.toBeNull();
    expect(screen.getByText("Run git status")).toBeTruthy();
    expect(screen.getByTestId("durable-command-queue").textContent).toContain(
      "Follow up after tests",
    );
    expect(screen.getByTestId("composer-plan-bar")).toBeTruthy();

    const allowButton = screen.getByRole("button", { name: "Allow once" });
    fireEvent.pointerDown(allowButton);
    fireEvent.click(allowButton);
    expect(respond).toHaveBeenCalledWith("allow");

    fireEvent.click(screen.getByRole("button", { name: "Cancel queued message" }));
    expect(cancelQueuedMessage).toHaveBeenCalledWith("q-1", undefined);
  });

  it("surfaces working state and Stop control inside AuxiliaryChatBar when inFlight", () => {
    const stop = vi.fn(async () => {});
    mockState.contract = makeFloatingContract({ inFlight: true, stop });

    render(
      <FloatingChatWindow
        target={TARGET}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    expect(screen.getByText(/Working for /)).toBeTruthy();
    const stopButtons = screen.getAllByRole("button", { name: "Stop" });
    fireEvent.click(stopButtons[0]!);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
