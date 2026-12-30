// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { ComposerInput } from "@/ui/features/chat/composer/ComposerInput";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { createNexusSessionModelProfile } from "./chatContract";
import { makeDashboard } from "./components/Dashboard";
import { harnessControlSupport } from "./harnesses";
import type { NexusUi } from "./runtime";
import { EMPTY_SESSION_MODEL_SNAPSHOT, type SessionModelSnapshot } from "./sessionModelState";
import type { NexusSnapshot } from "./store";

const { providerPort, usageState } = vi.hoisted(() => ({
  providerPort: {
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({
      available: false,
      provider: "opencode",
      buckets: [],
    }),
  },
  usageState: {
    accounts: [] as UsageAccount[],
    warn: 40,
    alert: 15,
    loading: false,
    error: null as string | null,
    readFailed: false,
  },
}));

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => providerPort,
}));
vi.mock("@/ports/usage/UsagePort", () => ({
  useUsage: () => usageState,
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

function snapshotWithCatalog(
  availability: "unsupported" | "unavailable",
  reasonMessage?: string,
): SessionModelSnapshot {
  return {
    ...EMPTY_SESSION_MODEL_SNAPSHOT,
    catalog: {
      agentId: "a_opencode",
      sessionId: "s_opencode",
      runtimeId: "rt_opencode",
      adapterGeneration: "gen-1",
      catalogRevision: "rev-1",
      availability,
      models: [],
      ...(reasonMessage ? { reason: { code: -32601, message: reasonMessage } } : {}),
    },
  };
}

describe("explicit unsupported model switch and compact in chat", () => {
  it("surfaces explicit unsupported and unavailable model catalog reasons in session profile presentation", () => {
    const unsupported = createNexusSessionModelProfile({
      snapshot: snapshotWithCatalog("unsupported", "Headed OpenCode does not expose model switching"),
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT,
      setDesired: () => false,
    });
    expect(unsupported.presentation?.readOnly).toBe(true);
    expect(unsupported.presentation?.readOnlyReason).toBe(
      "Model switching is not supported for this session: Headed OpenCode does not expose model switching",
    );
    expect(unsupported.presentation?.title).toContain(
      "Model switching is not supported for this session: Headed OpenCode does not expose model switching",
    );

    const unsupportedDefault = createNexusSessionModelProfile({
      snapshot: snapshotWithCatalog("unsupported"),
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT,
      setDesired: () => false,
    });
    expect(unsupportedDefault.presentation?.readOnlyReason).toBe(
      "Model switching is not supported for this session.",
    );

    const unavailable = createNexusSessionModelProfile({
      snapshot: snapshotWithCatalog("unavailable", "Runtime is reconnecting"),
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT,
      setDesired: () => false,
    });
    expect(unavailable.presentation?.readOnlyReason).toBe(
      "Model switching is currently unavailable: Runtime is reconnecting",
    );
  });

  it("shows explicit unsupported model and compact notices in chat while keeping the composer usable", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const snapshot = snapshotWithCatalog("unsupported", "Headed OpenCode cannot switch models");
    const profile = createNexusSessionModelProfile({
      snapshot,
      refreshCatalog: async () => snapshot,
      readSnapshot: () => snapshot,
      setDesired: () => false,
    });

    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "unsupported-controls", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: {
        inFlight: false,
        submit,
        stop: vi.fn(),
        compactAction: {
          label: "Compact",
          disabledReason: "This agent cannot compact from Lens",
          run: vi.fn(),
        },
      },
      addOns: {
        profile,
        telemetry: {
          context: {
            state: "Not supported",
            summary: "Context metering is not reported by this harness",
          },
          usage: {
            state: "Not supported",
            windows: [],
          },
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    // 1. Model chip carries the explicit unsupported reason cleanly in its accessible label and title.
    const modelChip = screen.getByRole("group", {
      name: /Model switching is not supported for this session: Headed OpenCode cannot switch models/i,
    });
    expect(modelChip.getAttribute("title")).toContain(
      "Model switching is not supported for this session: Headed OpenCode cannot switch models",
    );

    // 2. Context popover explicitly renders the unsupported compact notice visibly (not hover-only).
    const contextBtn = screen.getByTitle(/Context remaining/i);
    fireEvent.click(contextBtn);
    const compactBtn = screen.getByTestId("composer-context-compact-btn") as HTMLButtonElement;
    expect(compactBtn.disabled).toBe(true);
    expect(screen.getByTestId("composer-context-compact-reason").textContent).toBe(
      "This agent cannot compact from Lens",
    );

    // 3. Composer remains fully usable for sending the next prompt.
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    fireEvent.change(textarea, { target: { value: "Next turn still works" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "Next turn still works" }));
  });

  it("lists per-harness model switch and compact support in the Nexus harness status view", () => {
    const emptySnapshot = {
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
      gatewayOffline: false,
      members: [],
      threads: [],
      runtimes: [],
      conversationRevisions: {},
      sourceEpoch: 1,
    } as unknown as NexusSnapshot;
    const ui = {
      store: {
        getSnapshot: () => emptySnapshot,
        subscribe: () => () => {},
        refresh: vi.fn().mockResolvedValue(undefined),
      },
      ctx: {
        backend: { invoke: vi.fn().mockResolvedValue({}) },
        nav: { openSurface: vi.fn() },
        fail: vi.fn(),
      },
      showFirstBootWizard: () => false,
      dismissFirstBoot: vi.fn(),
      onIdentityChange: () => () => {},
      needsFirstBoot: () => false,
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
    } as unknown as NexusUi;

    const Dashboard = makeDashboard(ui);
    const { rerender } = render(
      <Dashboard params={{ view: "harness-status", harness: "opencode" }} active updateParams={() => {}} />,
    );
    expect(screen.getByTestId("nexus-harness-controls")).toBeTruthy();
    // wording: Ready / When offered by session / Not available.
    expect(screen.getByTestId("nexus-harness-control-compact-headed").textContent).toContain("Not available");
    expect(screen.getByTestId("nexus-harness-control-compact-headed").getAttribute("data-support")).toBe("unsupported");

    rerender(
      <Dashboard params={{ view: "harness-status", harness: "claude" }} active updateParams={() => {}} />,
    );
    expect(screen.getByTestId("nexus-harness-control-compact-headed").textContent).toContain("Ready");
    expect(screen.getByTestId("nexus-harness-control-compact-headed").getAttribute("data-support")).toBe("supported");
    expect(screen.getByTestId("nexus-harness-control-model-headless").textContent).toContain("Ready");

    // Verify agy entry exists in the shared per-harness support descriptor too.
    const agy = harnessControlSupport("agy");
    expect(agy?.compact.headless.level).toBe("supported");
    expect(agy?.modelSwitch.headless.level).toBe("session_advertised");
  });
});
