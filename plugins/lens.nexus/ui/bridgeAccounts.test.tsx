// @vitest-environment jsdom
import { rosterFixture } from "./rosterFixture";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
import { BridgeAccountsClient, scrubAccountSecrets } from "./bridgeAccounts";
import { BridgeLiveHub, type BridgeLiveTransport } from "./bridgeChatReader";
import { BRIDGE_SWITCH_KEYS } from "./bridgeSwitches";
import { createNexusManagerClient, type AccountView } from "./nexusManagerApi";
import { AgentAccountStore, createLegacyAgentAccountAdapter, getAgentAccountStore } from "./agentAccountStore";
import { signInHostFromUi } from "./accountSignIn";
import { AccountDialog } from "./components/profile/AccountDialog";
import { AccountSignInDialog } from "./components/AccountSignIn";
import { makeNexusUsageStrip } from "./components/NexusUsageStrip";
import { ProviderManagementDeco } from "./ProviderManagementDeco";
import { NexusUi } from "./runtime";
import { NexusStore } from "./store";
import type { NexusStatus } from "./model";
import type { PluginContext } from "./plugin-api";

type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function makeSdkBinding(handler: (call: Record<string, unknown>) => unknown | Promise<unknown>) {
  const controller = new AbortController();
  const seen: Array<Record<string, unknown>> = [];
  const binding: ObjectBinding = {
    daemonBootId: "boot_accounts_test",
    capabilities: [],
    signal: controller.signal,
    current: () => !controller.signal.aborted,
    observe: () => () => {},
    transport: {
      async write(bytes) {
        const call = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
        seen.push(call);
        const reply = await handler(call);
        return encoder.encode(JSON.stringify(reply));
      },
    },
  };
  return { binding, seen };
}

function createMockBridge(options?: {
  capabilities?: string[];
  onRequest?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}) {
  const emitRef: { current: EmitFn | null } = { current: null };
  const capabilities = options?.capabilities ?? [
    "agents",
    "history",
    "live_wal",
    "send",
    "operator_proof",
  ];
  const requestSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (!options?.onRequest) return { ok: false as const, error: "not_implemented" };
    try {
      const result = await options.onRequest(method, params);
      return { ok: true as const, result };
    } catch (error) {
      const errObj = error as Error & { kind?: string; code?: number; data?: unknown };
      return {
        ok: false as const,
        error: errObj instanceof Error ? errObj.message : String(error),
        ...(errObj?.kind ? { kind: errObj.kind } : {}),
        ...(typeof errObj?.code === "number" ? { code: errObj.code } : {}),
        ...(errObj?.data !== undefined ? { data: errObj.data } : {}),
      };
    }
  });
  const transport: BridgeLiveTransport = {
    async status() {
      return { available: false, reason: "connecting" };
    },
    request: requestSpy,
    onEvent(listener) {
      emitRef.current = listener;
      return () => {
        emitRef.current = null;
      };
    },
  };
  const connect = (bootId = "boot_accounts_test") => {
    emitRef.current?.({
      type: "status",
      status: { available: true, daemonBootId: bootId, capabilities },
    });
    emitRef.current?.({
      type: "subscribed",
      daemonBootId: bootId,
      snapshot: null,
      replay: [],
    });
  };
  const emitAccountsChanged = (data: Record<string, unknown> = { reason: "updated" }) => {
    emitRef.current?.({
      type: "event",
      event: "live.accounts",
      data,
    });
  };
  return { transport, requestSpy, connect, emitAccountsChanged };
}

function makeAccount(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "acc_claude_work",
    harness: "claude",
    label: "Work Claude",
    profileMode: "isolated",
    expectedHandle: "work@example.test",
    status: "active",
    signinHint: null,
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    lastVerifiedAt: "2026-12-26T10:00:00.000Z",
    attachedIdentities: [],
    usage: {
      windows: [{ label: "5h", weekly: false, percentLeft: 76, resetsAt: null }],
      observedAt: "2026-12-26T10:00:00.000Z",
      stale: false,
    },
    proxyUrl: null,
    ...overrides,
  };
}

function makeCtx(
  invoke: ReturnType<typeof vi.fn>,
  nexusConnect?: () => Promise<ObjectBinding>,
): PluginContext {
  return {
    nexus: rosterFixture(),
    backend: { invoke },
    ...(nexusConnect ? { nexus: { connect: nexusConnect, retire: vi.fn() } } : {}),
    storage: { get: (_: string, fallback: unknown) => fallback, set: () => {} },
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;
}

describe("bridgeAccounts", () => {
  const prevElectron = window.lensElectron;

  afterEach(() => {
    window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
    window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.history);
    window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.send);
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: prevElectron,
    });
  });

  it("scrubs sensitive credential keys and secret values defensively", () => {
    const cleaned = scrubAccountSecrets({
      id: "acc_1",
      label: "Work",
      signinHint: "debug sk-plainsecret12345678 Bearer supersecret99999 http://user:pass@proxy.test:8080",
      accessToken: "must-strip",
      envOverrides: { SECRET_KEY: "must-strip" },
      oauthPayload: { refreshToken: "must-strip" },
      keptAt: "/home/user/.nexus/kept",
    }) as Record<string, unknown>;

    expect(cleaned.id).toBe("acc_1");
    expect(cleaned.accessToken).toBeUndefined();
    expect(cleaned.envOverrides).toBeUndefined();
    expect(cleaned.oauthPayload).toBeUndefined();
    expect(cleaned.keptAt).toBeUndefined();
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain("must-strip");
    expect(serialized).not.toContain("sk-plainsecret12345678");
    expect(serialized).not.toContain("supersecret99999");
    expect(serialized).not.toContain("user:pass@proxy.test");
    expect(serialized).not.toContain("/home/user");
  });

  it("keeps the Gateway path untouched when no SDK connector is present", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "accounts_list") {
        return { providerAvailable: true, accounts: [makeAccount()], canRemove: false };
      }
      return {};
    });
    const mock = createMockBridge();
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: mock.transport },
    });
    const ui = new NexusUi(makeCtx(invoke));
    try {
      const client = createNexusManagerClient(ui.ctx.backend);
      const listed = await client.listAccounts();
      expect(listed.providerAvailable).toBe(true);
      expect(listed.accounts[0]?.label).toBe("Work Claude");
      expect(invoke).toHaveBeenCalledWith("accounts_list", {});
      expect(mock.requestSpy).not.toHaveBeenCalled();
    } finally {
      ui.dispose();
    }
  });

  it("routes list, usage, attach, remove conflict, and sign-in through SDK Account with zero bridgeLive or Gateway calls and zero leaked secrets", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");

    const openExternal = vi.fn(async () => ({ ok: true }));
    let accounts: Array<Record<string, unknown>> = [
      {
        ...makeAccount({
          id: "acc_claude_work",
          label: "Work Claude",
          usage: {
            windows: [{ label: "5h", weekly: false, percentLeft: 76, resetsAt: null }],
            observedAt: "2026-12-26T10:00:00.000Z",
            stale: false,
          },
        }),
        accessToken: "secret-access-token-never-in-dom",
        envOverrides: { CLAUDE_SECRET: "secret-override-never-in-dom" },
      },
      {
        ...makeAccount({
          id: "acc_claude_personal",
          label: "Personal Claude",
          expectedHandle: "personal@example.test",
          usage: {
            windows: [{ label: "5h", weekly: false, percentLeft: 91, resetsAt: null }],
            observedAt: "2026-12-26T10:00:00.000Z",
            stale: false,
          },
        }),
      },
    ];
    let loginState: "pending" | "succeeded" = "pending";
    const loginId = "login_bridge_screen_1";

    const { binding, seen: sdkCalls } = makeSdkBinding((call) => {
      if (call.method === "agents.roster") {
        return {
          nodeId: "node_local",
          daemonBootId: "boot_accounts_test",
          livePosition: { bootId: "boot_accounts_test", liveSeq: 1 },
          agents: [
            {
              agentId: "agt_worker",
              sessionId: "s_worker",
              name: "worker",
              harness: "claude",
            },
          ],
        };
      }
      if (call.method === "accounts.list") {
        return { providerAvailable: true, canRemove: true, accounts };
      }
      if (call.method === "accounts.login.harnesses") {
        return {
          harnesses: [
            {
              harness: "claude",
              label: "Claude",
              modes: ["browser"],
              defaultMode: "browser",
            },
          ],
        };
      }
      if (call.method === "accounts.login.status") {
        return {
          loginId,
          accountId: "acc_new_claude",
          harness: "claude",
          mode: "browser",
          state: loginState,
          url: "https://auth.example.test/authorize?state=clean_bridge_state",
          expiresAt: "2026-12-30T14:00:00Z",
          expectedHandle: loginState === "succeeded" ? "fresh@example.test" : null,
          accountLabel: "Fresh Claude",
          accessToken: "secret-login-token-never-in-dom",
        };
      }
      if (call.method === "accounts.proxy.get") {
        return {
          agentId: "agt_worker",
          proxyUrl: null,
          effectiveProxyUrl: null,
          inheritedFromAccountId: null,
        };
      }
      if (call.method === "live.command") {
        const outer = call.params as Record<string, unknown>;
        const cmd = outer.method;
        const inner = (outer.params ?? {}) as Record<string, unknown>;
        if (cmd === "accounts.attach") {
          const targetId = String(inner.accountId);
          accounts = accounts.map((acc) => ({
            ...acc,
            attachedIdentities:
              acc.id === targetId ? [{ agentId: String(inner.agentId), name: "worker" }] : [],
          }));
          return {
            ok: true,
            callId: outer.callId,
            status: "done",
            result: {
              attachments: {
                agentId: String(inner.agentId),
                byHarness: { claude: targetId },
                version: 2,
              },
            },
          };
        }
        if (cmd === "accounts.usage.refresh") {
          accounts = accounts.map((acc) =>
            acc.id === inner.id
              ? {
                  ...acc,
                  usage: {
                    windows: [{ label: "5h", weekly: false, percentLeft: 64, resetsAt: null }],
                    observedAt: "2026-12-26T10:05:00.000Z",
                    stale: false,
                  },
                }
              : acc,
          );
          return {
            ok: true,
            callId: outer.callId,
            status: "done",
            result: { account: accounts.find((a) => a.id === inner.id) },
          };
        }
        if (cmd === "accounts.remove") {
          return {
            ok: false,
            callId: outer.callId,
            status: "refused",
            message: "agents are still running on this account",
          };
        }
        if (cmd === "accounts.login.start") {
          return {
            ok: true,
            callId: outer.callId,
            status: "done",
            result: {
              ok: true,
              loginId,
              accountId: "acc_new_claude",
              harness: "claude",
              mode: "browser",
              state: "pending",
              url: "https://auth.example.test/authorize?state=clean_bridge_state",
              expiresAt: "2026-12-30T14:00:00Z",
              envOverrides: { SECRET_ENV: "secret-login-env-never-in-dom" },
            },
          };
        }
        if (cmd === "accounts.login.cancel") {
          return {
            ok: true,
            callId: outer.callId,
            status: "done",
            result: {
              loginId,
              accountId: "acc_new_claude",
              harness: "claude",
              mode: "browser",
              state: "cancelled",
              expiresAt: "2026-12-30T14:00:00Z",
            },
          };
        }
      }
      throw new Error(`unexpected SDK call: ${String(call.method)}`);
    });

    const mock = createMockBridge({
      onRequest: async (method, params) => {
        if (method === "core.query") {
          const q = params?.method;
          if (q === "whoami") {
            return { localOperatorName: "operator", localOperatorProject: "default", nodeId: "node_local" };
          }
          if (q === "agents.roster") {
            return {
              livePosition: { bootId: "boot_accounts_test", liveSeq: 1 },
              agents: [
                {
                  agentId: "agt_worker",
                  sessionId: "s_worker",
                  name: "worker",
                  harness: "claude",
                  mode: "headless",
                  computer: "local",
                  project: "default",
                  presence: "online",
                  turnActive: false,
                  backgroundTasks: 0,
                  subagents: [],
                  openQuestions: [],
                },
              ],
            };
          }
        }
        throw new Error(`legacy bridgeLive must not receive account call: ${method}/${String(params?.method ?? "")}`);
      },
    });

    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: mock.transport, openExternal },
    });

    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "status") {
        return { configured: false, connected: false, recordingMode: "bridge", gatewayUrl: "bridge://local" };
      }
      throw new Error(`Gateway invoke must not be called when local SDK accounts are active: ${cmd}`);
    });
    const connectNexus = vi.fn(async () => binding);
    const ui = new NexusUi(makeCtx(invoke, connectNexus));

    try {
      await act(async () => {
        mock.connect();
        await Promise.resolve();
      });

      // 1. Shared store & usage strip load over SDK with 0 Gateway calls.
      const UsageStrip = makeNexusUsageStrip(ui);
      const { unmount: unmountStrip } = render(<UsageStrip />);
      await waitFor(() => {
        expect(screen.getByTestId("nexus-usage-strip")).toBeTruthy();
      });
      expect(document.body.textContent).not.toContain("secret-access-token-never-in-dom");
      expect(document.body.textContent).not.toContain("secret-override-never-in-dom");
      expect(document.body.textContent).not.toContain("acc_claude_work");
      expect(document.body.textContent).not.toContain("acc_claude_personal");
      unmountStrip();

      // 2. Provider Management lists accounts by NAME (never account ID) with 0 Gateway calls.
      const { unmount: unmountPm } = render(<ProviderManagementDeco ui={ui} />);
      await waitFor(() => {
        expect(screen.getByText("Work Claude")).toBeTruthy();
      });
      expect(document.body.textContent).not.toContain("secret-access-token-never-in-dom");
      expect(document.body.textContent).not.toContain("acc_claude_work");
      expect(document.body.textContent).not.toContain("acc_claude_personal");
      unmountPm();

      // 3. AccountDialog attaches Personal Claude to worker over signed SDK Account.attachToAgent.
      const store = getAgentAccountStore(ui);
      store.ensureLoaded();
      await waitFor(() => {
        expect(store.getSnapshot().status).toBe("ready");
      });
      const onChanged = vi.fn();
      const onClose = vi.fn();
      const { unmount: unmountDialog } = render(
        <AccountDialog
          ui={ui}
          member={{ agentId: "agt_worker", name: "worker", agent: "claude", presence: "online" } as never}
          harness="claude"
          accounts={{
            accounts: [...store.getSnapshot().accounts],
            current: undefined,
            busy: false,
            attach: () => {},
            reload: () => {},
          }}
          onChanged={onChanged}
          onClose={onClose}
        />,
      );
      fireEvent.click(screen.getByText(/Personal Claude/));
      await waitFor(() => {
        expect(onChanged).toHaveBeenCalledTimes(1);
      });
      unmountDialog();

      // 4. Removal refusal classifies running-agents conflict without touching Gateway.
      const client = createNexusManagerClient(ui.ctx.backend);
      const removed = await client.removeAccount("acc_claude_personal", "rev-1");
      expect(removed).toEqual({
        outcome: "agents_running",
        agents: [],
      });

      // 5. Usage refresh updates percentage over signed SDK Account.refreshUsage.
      const refreshed = await client.refreshUsage("acc_claude_work");
      expect(refreshed.usage.windows[0]?.percentLeft).toBe(64);

      // 6. Browser sign-in opens allowlisted https:// URL via openExternal and finishes on live.accounts push.
      const host = signInHostFromUi(ui)!;
      expect(host).not.toBeNull();
      const onSignedIn = vi.fn();
      const { unmount: unmountSignIn } = render(
        <AccountSignInDialog host={host} onSignedIn={onSignedIn} onClose={() => {}} />,
      );
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /^Sign in$/ })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: /^Sign in$/ }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "I understand, continue" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "I understand, continue" }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Open in browser/i })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: /Open in browser/i }));
      await waitFor(() => {
        expect(openExternal).toHaveBeenCalledWith(
          "https://auth.example.test/authorize?state=clean_bridge_state",
        );
      });
      expect(document.body.textContent).not.toContain("secret-login-env-never-in-dom");
      expect(document.body.textContent).not.toContain("secret-login-token-never-in-dom");
      expect(document.body.textContent).not.toContain("acc_new_claude");

      // Push live.accounts completion -> dialog settles immediately.
      loginState = "succeeded";
      await act(async () => {
        mock.emitAccountsChanged({ reason: "login_succeeded", loginId });
      });
      await waitFor(() => {
        expect(onSignedIn).toHaveBeenCalledTimes(1);
      });
      unmountSignIn();

      // Zero accounts/identities/proxy Gateway invokes and zero legacy bridgeLive account calls!
      const nonStatusCalls = invoke.mock.calls.filter(
        ([cmd]) => cmd !== "status" && cmd !== "set_local_bridge_mode",
      );
      expect(nonStatusCalls).toEqual([]);
      expect(sdkCalls.some((c) => c.method === "accounts.list")).toBe(true);
      expect(
        sdkCalls.some(
          (c) => c.method === "live.command" && (c.params as Record<string, unknown>)?.method === "accounts.attach",
        ),
      ).toBe(true);
    } finally {
      ui.dispose();
    }
  });

  it("never treats absent status, disconnected remote Gateway, or unverified loopback tunnel as local even with a live local bridge nodeId", () => {
    const mock = createMockBridge();
    const hub = new BridgeLiveHub(mock.transport);
    hub.start();
    mock.connect();
    const connectNexus = vi.fn();

    let status: NexusStatus | null = null;
    const client = new BridgeAccountsClient(hub, () => status, () => "node_local_live", {
      connectNexus,
    });

    // Absent status -> not local.
    expect(client.isReadActive()).toBe(false);

    // Connected remote Gateway -> not local.
    status = {
      configured: true,
      connected: true,
      recordingMode: "gateway",
      nodeId: "node_remote",
      gatewayUrl: "https://remote.example.test:4100",
    };
    expect(client.isReadActive()).toBe(false);

    // Disconnected remote Gateway with null nodeId -> not local.
    status = {
      configured: true,
      connected: false,
      recordingMode: "gateway",
      nodeId: null,
      gatewayUrl: "https://remote.example.test:4100",
      localGatewayUrl: "http://127.0.0.1:4100",
    };
    expect(client.isReadActive()).toBe(false);

    // Disconnected unverified loopback tunnel with null nodeId -> not local.
    status = {
      configured: true,
      connected: false,
      recordingMode: "gateway",
      nodeId: null,
      gatewayUrl: "http://127.0.0.1:14100",
      localGatewayUrl: "http://127.0.0.1:4100",
    };
    expect(client.isReadActive()).toBe(false);

    // Matching nonempty nodeId confirms local.
    status = {
      configured: true,
      connected: true,
      recordingMode: "gateway",
      nodeId: "node_local_live",
      gatewayUrl: "http://127.0.0.1:14100",
      localGatewayUrl: null,
    };
    expect(client.isReadActive()).toBe(true);
    expect(connectNexus).not.toHaveBeenCalled();
    hub.stop();
  });

  it("clears AgentAccountStore immediately on two-stage NexusStore switch, waits while roster is held, and refreshes on publication", async () => {
    let gatewayUrl = "http://127.0.0.1:4100";
    let localGatewayUrl: string | null = "http://127.0.0.1:4100";
    let holdMembers = false;
    const pendingMembers: { release?: () => void } = {};

    const { binding, seen } = makeSdkBinding((call) => {
      if (call.method === "accounts.list") {
        return {
          providerAvailable: true,
          canRemove: true,
          accounts: [makeAccount({ id: "acc_local_1", label: "Local Claude" })],
        };
      }
      throw new Error(`unexpected ${String(call.method)}`);
    });
    const connectNexus = vi.fn(async () => binding);
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl,
          localGatewayUrl,
          recordingMode: "gateway",
          writeAuthenticated: true,
          localOperatorName: "Operator",
          localOperatorProject: "main",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "members") {
        if (holdMembers) {
          await new Promise<void>((resolve) => {
            pendingMembers.release = resolve;
          });
        }
        return { members: [] };
      }
      if (verb === "accounts_list") {
        return {
          providerAvailable: true,
          canRemove: false,
          accounts: [makeAccount({ id: "acc_remote_1", label: "Remote Codex", harness: "codex" })],
        };
      }
      return undefined;
    });

    const ctx = makeCtx(invoke, connectNexus);
    const nexusStore = new NexusStore(ctx);
    await nexusStore.refresh();

    const mock = createMockBridge();
    const hub = new BridgeLiveHub(mock.transport);
    const bridgeAccounts = new BridgeAccountsClient(
      hub,
      () => nexusStore.getSnapshot().status,
      () => null,
      {
        connectNexus,
        isReplacingAuthority: () => nexusStore.replacingPublishedAuthority,
        getSourceSignature: () => {
          const snap = nexusStore.getSnapshot();
          return `${nexusStore.replacingPublishedAuthority ? "1" : "0"}\0${snap.sourceEpoch}\0${snap.status?.gatewayUrl ?? ""}`;
        },
      },
    );
    const ui = Object.create(NexusUi.prototype) as NexusUi;
    Object.assign(ui, { store: nexusStore, ctx, bridgeAccounts });
    const { registerBridgeAccountsForBackend } = await import("./bridgeAccounts");
    registerBridgeAccountsForBackend(ctx.backend, bridgeAccounts);

    const accountStore = new AgentAccountStore(createLegacyAgentAccountAdapter(ui));
    const unsub = accountStore.subscribe(() => {});
    try {
      accountStore.ensureLoaded();
      await waitFor(() => expect(accountStore.getSnapshot().status).toBe("ready"));
      expect(accountStore.getSnapshot().accounts.map((a) => a.label)).toEqual(["Local Claude"]);
      expect(seen).toHaveLength(1);

      // Stage 1: switch confirmed local -> remote Gateway while remote roster is held.
      gatewayUrl = "https://remote.example:4100";
      localGatewayUrl = null;
      holdMembers = true;
      const switching = nexusStore.refresh();
      await waitFor(() => expect(nexusStore.replacingPublishedAuthority).toBe(true));

      // Must clear stale local accounts immediately, block direct Gateway fallback, and MUST NOT repopulate while held.
      expect(accountStore.getSnapshot().status).toBe("loading");
      expect(accountStore.getSnapshot().accounts).toEqual([]);
      expect(bridgeAccounts.shouldBlockGatewayFallback()).toBe(true);
      await expect(createNexusManagerClient(ctx.backend).listAccounts()).rejects.toThrow(/switching/i);
      expect(seen).toHaveLength(1);
      expect(invoke.mock.calls.filter(([v]) => v === "accounts_list")).toHaveLength(0);

      // Stage 2: release roster -> remote status publishes without a second sourceEpoch bump.
      pendingMembers.release?.();
      await switching;
      expect(nexusStore.replacingPublishedAuthority).toBe(false);

      await waitFor(() => expect(accountStore.getSnapshot().status).toBe("ready"));
      expect(accountStore.getSnapshot().accounts.map((a) => a.label)).toEqual(["Remote Codex"]);
      expect(seen).toHaveLength(1);
      expect(invoke.mock.calls.filter(([v]) => v === "accounts_list")).toHaveLength(1);
    } finally {
      unsub();
      accountStore.dispose();
      nexusStore.dispose();
      hub.stop();
    }
  });

  it("binds Agent and newly signed-in Account through real nexusPort for attach and detach", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");

    const sdk = await import("@egregore/nexus-sdk/objects");
    const { createRequire } = await import("node:module");
    const { nexusWindows } = createRequire(import.meta.url)("../../../electron/nexusPort.cjs") as {
      nexusWindows: (connect: () => Promise<unknown>, objects: () => unknown) => {
        grant: (
          ev: { sender: unknown; senderFrame: unknown },
          boot: string,
          current: () => boolean,
        ) => Promise<{
          generation: string;
          daemonBootId: string;
          nodeId: string | null;
          capabilities: readonly string[];
        }>;
        dispatch: (
          ev: { sender: unknown; senderFrame: unknown },
          generation: string,
          bytes: Uint8Array,
        ) => Promise<Uint8Array | string | { reason: string }>;
        reset: () => void;
      };
    };
    const { EventEmitter } = await import("node:events");
    const sender = new EventEmitter() as InstanceType<typeof EventEmitter> & {
      mainFrame: Record<string, unknown>;
      isDestroyed: () => boolean;
    };
    sender.mainFrame = {};
    sender.isDestroyed = () => false;
    const winEvent = { sender, senderFrame: sender.mainFrame };

    let accountsList: Array<Record<string, unknown>> = [
      makeAccount({ id: "acc_existing", label: "Existing Claude" }) as unknown as Record<string, unknown>,
    ];
    let loginState: "pending" | "succeeded" = "pending";
    const committed: string[] = [];

    const windows = nexusWindows(async () => ({
      daemonBootId: "boot_port_test",
      nodeId: "node_local_port",
      capabilities: [],
      transport: {
        async write(bytes: Uint8Array, options: { operator?: boolean; authorize: (c: unknown) => boolean; current: () => boolean }) {
          const call = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
          if (!options.current() || !options.authorize(call)) {
            throw Object.assign(new Error("not_reached"), { state: "not_reached" });
          }
          if (options.operator) {
            if (call.method === "agents.roster") {
              return Buffer.from(
                JSON.stringify({
                  nodeId: "node_local_port",
                  daemonBootId: "boot_port_test",
                  livePosition: { bootId: "boot_port_test", liveSeq: 1 },
                  agents: [{ agentId: "agt_worker", name: "worker", sessionId: "s_worker" }],
                }),
              );
            }
            if (call.method === "accounts.list") {
              return Buffer.from(
                JSON.stringify({ providerAvailable: true, canRemove: true, accounts: accountsList }),
              );
            }
            if (call.method === "accounts.login.harnesses") {
              return Buffer.from(
                JSON.stringify({
                  harnesses: [{ harness: "claude", label: "Claude", modes: ["browser"], defaultMode: "browser" }],
                }),
              );
            }
            if (call.method === "accounts.login.status") {
              return Buffer.from(
                JSON.stringify({
                  loginId: "login_fresh_1",
                  accountId: "acc_fresh_signed_in",
                  harness: "claude",
                  mode: "browser",
                  state: loginState,
                  expiresAt: "2026-12-30T14:00:00Z",
                }),
              );
            }
            throw new Error(`unexpected operator query ${String(call.method)}`);
          }
          const outer = call.params as Record<string, unknown>;
          const inner = outer.method as string;
          const params = (outer.params ?? {}) as Record<string, unknown>;
          committed.push(inner);
          if (inner === "accounts.login.start") {
            return Buffer.from(
              JSON.stringify({
                ok: true,
                status: "done",
                callId: outer.callId,
                result: {
                  loginId: "login_fresh_1",
                  accountId: "acc_fresh_signed_in",
                  harness: "claude",
                  mode: "browser",
                  state: "pending",
                  expiresAt: "2026-12-30T14:00:00Z",
                },
              }),
            );
          }
          if (inner === "accounts.attach") {
            return Buffer.from(
              JSON.stringify({
                ok: true,
                status: "done",
                callId: outer.callId,
                result: {
                  attachments: {
                    agentId: params.agentId,
                    byHarness: { claude: params.accountId },
                    version: 3,
                  },
                },
              }),
            );
          }
          if (inner === "accounts.detach") {
            return Buffer.from(
              JSON.stringify({
                ok: true,
                status: "done",
                callId: outer.callId,
                result: {
                  attachments: {
                    agentId: params.agentId,
                    byHarness: {},
                    version: 4,
                  },
                },
              }),
            );
          }
          throw new Error(`unexpected command ${inner}`);
        },
      },
    }), () => sdk);

    const grant = await windows.grant(winEvent, "boot_port_test", () => true);
    const portBinding: ObjectBinding = {
      daemonBootId: grant.daemonBootId,
      capabilities: grant.capabilities,
      signal: new AbortController().signal,
      current: () => true,
      observe: () => () => {},
      transport: {
        async write(bytes) {
          const res = await windows.dispatch(winEvent, grant.generation, new Uint8Array(bytes));
          if (res === "not_reached" || res === "unknown") {
            throw Object.assign(new Error(res), { state: res });
          }
          if (res && typeof res === "object" && !ArrayBuffer.isView(res) && "reason" in res) {
            throw Object.assign(new Error(res.reason), { state: "refused" });
          }
          return res as Uint8Array;
        },
      },
    };

    const mock = createMockBridge();
    const hub = new BridgeLiveHub(mock.transport);
    const client = new BridgeAccountsClient(
      hub,
      () => ({ configured: true, connected: false, recordingMode: "bridge", gatewayUrl: "bridge://local" }),
      () => "node_local_port",
      { connectNexus: async () => portBinding },
    );

    try {
      // Load initial accounts WITHOUT calling Agent.list first, then sign in a new account,
      // attach the newly signed-in account, and detach it — all enforced by real nexusPort.cjs.
      await client.listAccounts();
      await client.loginHarnesses();
      const started = await client.loginStart({ harness: "claude" });
      expect(started.loginId).toBe("login_fresh_1");
      loginState = "succeeded";
      accountsList = [
        ...accountsList,
        makeAccount({ id: "acc_fresh_signed_in", label: "Fresh Claude" }) as unknown as Record<string, unknown>,
      ];
      const status = await client.loginStatus("login_fresh_1");
      expect(status.state).toBe("succeeded");

      const attached = await client.attachIdentityAccount("agt_worker", "acc_fresh_signed_in", true);
      expect(attached.byHarness.claude).toBe("acc_fresh_signed_in");
      const detached = await client.detachIdentityAccount("agt_worker", "claude");
      expect(detached.byHarness).toEqual({});
      expect(committed).toEqual(["accounts.login.start", "accounts.attach", "accounts.detach"]);
    } finally {
      windows.reset();
      hub.stop();
    }
  });

  it("gates mutations on bridge Send switch (including after held connect) with zero HTTP fallback, and blocks HTTP during replacingPublishedAuthority even without connectNexus", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "0");

    const { binding, seen } = makeSdkBinding((call) => {
      if (call.method === "accounts.list") {
        return { providerAvailable: true, canRemove: true, accounts: [makeAccount()] };
      }
      throw new Error(`mutation must not reach SDK when Send is off: ${String(call.method)}`);
    });
    const invoke = vi.fn(async () => {
      throw new Error("Gateway HTTP must not be called");
    });
    const mock = createMockBridge();
    const hub = new BridgeLiveHub(mock.transport);

    let replacing = false;
    let releaseConnect: (() => void) | null = null;
    const connectNexus = vi.fn(async () => {
      if (releaseConnect) {
        await new Promise<void>((resolve) => {
          const prev = releaseConnect;
          releaseConnect = () => {
            prev?.();
            resolve();
          };
        });
      }
      return binding;
    });

    const localStatus: NexusStatus = {
      configured: true,
      connected: true,
      recordingMode: "gateway",
      gatewayUrl: "http://127.0.0.1:4100",
      localGatewayUrl: "http://127.0.0.1:4100",
    };

    const bridgeClient = new BridgeAccountsClient(hub, () => localStatus, () => null, {
      connectNexus,
      isReplacingAuthority: () => replacing,
    });
    const { registerBridgeAccountsForBackend } = await import("./bridgeAccounts");
    const backend = { invoke } as unknown as PluginContext["backend"];
    registerBridgeAccountsForBackend(backend, bridgeClient);
    const manager = createNexusManagerClient(backend);

    // 1. Confirmed local Gateway + Agents on + Send off: reads use SDK, mutations reject with ZERO HTTP fallback.
    expect(bridgeClient.isReadActive()).toBe(true);
    expect(bridgeClient.isWriteActive()).toBe(false);
    expect(bridgeClient.shouldBlockGatewayFallback()).toBe(true);
    const listed = await manager.listAccounts();
    expect(listed.accounts).toHaveLength(1);
    await expect(manager.renameAccount("acc_claude_work", "Blocked")).rejects.toThrow(/Enable bridge sending/i);
    await expect(manager.loginStart({ harness: "claude" })).rejects.toThrow(/Enable bridge sending/i);
    expect(invoke).not.toHaveBeenCalled();

    // 2. Held connect where Send turns off before connect resolves: zero SDK mutation writes and zero HTTP.
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
    let holdResolve!: () => void;
    const heldConnect = vi.fn(
      () =>
        new Promise<ObjectBinding>((resolve) => {
          holdResolve = () => resolve(binding);
        }),
    );
    const heldClient = new BridgeAccountsClient(hub, () => localStatus, () => null, {
      connectNexus: heldConnect,
      isReplacingAuthority: () => replacing,
    });
    const pendingRename = heldClient.renameAccount("acc_claude_work", "AfterSendOff");
    await waitFor(() => expect(heldConnect).toHaveBeenCalledTimes(1));
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "0");
    holdResolve();
    await expect(pendingRename).rejects.toThrow(/Enable bridge sending/i);
    expect(seen.map((c) => c.method)).toEqual(["accounts.list"]);

    // 3. Missing connectNexus during replacingPublishedAuthority still blocks HTTP fallback.
    replacing = true;
    const noConnClient = new BridgeAccountsClient(hub, () => localStatus, () => null, {
      isReplacingAuthority: () => replacing,
    });
    const noConnBackend = { invoke: vi.fn(async () => ({ accounts: [], providerAvailable: true })) } as unknown as PluginContext["backend"];
    registerBridgeAccountsForBackend(noConnBackend, noConnClient);
    expect(noConnClient.shouldBlockGatewayFallback()).toBe(true);
    await expect(createNexusManagerClient(noConnBackend).listAccounts()).rejects.toThrow(/switching/i);
    expect(noConnBackend.invoke).not.toHaveBeenCalled();
    hub.stop();
  });
});
