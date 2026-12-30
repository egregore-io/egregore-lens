// @vitest-environment jsdom
// scripts design: script system identities on the existing Nexus > Jobs rows and job page.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { setScriptIdentityState } from "./jobsPageCommands";
import { resetLoopsCacheForTest, type LoopCandidate, type LoopRow, type LoopsBackend } from "./loopsApi";
import type { NexusUi } from "./runtime";
import { createLegacyScriptIdentitiesAdapter, ScriptIdentitiesStore } from "./scriptIdentitiesStore";
import {
  attachIdentities,
  canMutateScriptIdentities,
  isLocalScriptIdentityTarget,
  readScriptIdentitiesOverSdk,
  scriptsCli,
  seenAgo,
  seenText,
  type SystemIdentity,
} from "./systemIdentities";

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

const NOW = Date.now();
const MIN = 60_000;

const digest: LoopRow = {
  id: "0123456789abcdef0123456789abcdef", name: "Nightly digest", kind: "script", command: "python3 /home/e/bin/nightly_digest.py",
  target: "agent:planner", delivery: "quiet", schedule: "Daily at 00:00", project: "lens", owner_kind: "agent", owner_id: "planner",
  scheduler: "systemd", unit: "lens-nexus-loop-1.timer", origin: "managed", enabled: true, made_by: "You",
  result: "success", last_run: null, next_run: null, attention: null, changed_at: null, allowed_actors: [],
};
const found = (name: string): LoopCandidate => ({
  id: `systemd:${name}.timer`, name, kind: "script", target: null, schedule: "Every 5 minutes", unit: `${name}.timer`,
  enabled: true, last_run: null, next_run: null, result: null, attention: null, origin: "systemd",
});

const identity = (name: string, extra: Partial<SystemIdentity> = {}): SystemIdentity => ({
  agentId: `a_${name}`, name, owner: "Supervisor", state: "active",
  fingerprint: { path: `/home/e/bin/${name}.py`, sha256: "9c2e41d7aa55" }, lastSeenAt: NOW - 2 * MIN, createdAt: NOW - 20 * 86_400_000,
  activity: [{ event: "created", at: NOW - 20 * 86_400_000 }], ...extra,
});

function makeSdkIdentitiesUi(
  getIdentities: () => readonly SystemIdentity[],
  invoke: LoopsBackend["invoke"],
  options: { unavailable?: boolean; omitShow?: boolean } = {},
): NexusUi {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const connect = vi.fn(async () => {
    const controller = new AbortController();
    return {
      nodeId: "node-local",
      generation: "grant-scripts",
      daemonBootId: "boot-scripts",
      capabilities: [],
      signal: controller.signal,
      current: () => !controller.signal.aborted,
      transport: {
        async write(bytes: Uint8Array) {
          const call = JSON.parse(decoder.decode(bytes)) as {
            method: string;
            params: Record<string, unknown>;
          };
          if (call.method === "local.system.list") {
            if (options.unavailable) {
              throw Object.assign(new Error("refused"), { state: "refused" });
            }
            return encoder.encode(
              JSON.stringify(getIdentities().map(({ activity: _, ...row }) => row)),
            );
          }
          if (call.method === "local.system.show") {
            if (options.omitShow) {
              throw Object.assign(new Error("refused"), { state: "refused" });
            }
            const row = getIdentities().find((i) => i.name === call.params.name);
            if (!row) {
              throw Object.assign(new Error("refused"), { state: "refused" });
            }
            return encoder.encode(JSON.stringify(row));
          }
          throw new Error(`unexpected local query ${call.method}`);
        },
      },
    };
  });
  return {
    store: {
      getSnapshot: () => ({
        status: {
          connected: true,
          gatewayUrl: "http://127.0.0.1:4100",
          localGatewayUrl: "http://127.0.0.1:4100",
          nodeId: "node-local",
          sourceGeneration: "gen-local",
        },
        sourceEpoch: 1,
        gatewayOffline: false,
      }),
      subscribe: () => () => undefined,
    },
    bridgeAgents: { nodeId: () => "node-local" },
    ctx: { backend: { invoke }, nexus: { connect } },
  } as unknown as NexusUi;
}

function setup(options: { unavailable?: boolean } = {}) {
  let identities: SystemIdentity[] = [
    identity("pm-notice", { activity: [{ event: "created", at: NOW - 20 * 86_400_000 },
      { event: "fingerprint_changed", at: NOW - 3 * 3_600_000, from: { path: "/home/e/bin/pm-notice.py", sha256: "a1f30b52ffee" } }] }),
    identity("stuck-watch"),
    identity("nightly-digest", { state: "revoked", fingerprint: { path: "/home/e/bin/nightly_digest.py", sha256: "77aa" } }),
    identity("/home/e/bin/orphan.py"),
  ];
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") return { loops: [digest], candidates: [found("pm-notice"), found("nexus-stuck-watch")], scheduler: "systemd", companion_ready: true };
    if (verb === "loops_history") return { entries: [] };
    if (verb === "system_identity_revoke" || verb === "system_identity_restore") {
      const state = verb === "system_identity_revoke" ? "revoked" : "active";
      identities = identities.map(i => i.name === args?.name ? { ...i, state } : i);
      return { name: args?.name, state };
    }
    throw new Error(`unexpected ${verb}`);
  });
  const ui = makeSdkIdentitiesUi(() => identities, invoke as LoopsBackend["invoke"], options);
  render(<LoopsPage backend={{ invoke } as LoopsBackend} ui={ui} />);
  return { invoke };
}

const foundPanel = () => within(screen.getByRole("heading", { name: /Found on this machine/ }).closest("section")!);

describe("script identities: helpers", () => {
  it("attaches each identity to one job by name, unit suffix or script path, and keeps the rest", () => {
    const ids = [identity("pm-notice"), identity("stuck-watch"), identity("x", { fingerprint: { path: "/home/e/bin/nightly_digest.py", sha256: "1" } }), identity("loose")];
    const { byJob, unattached } = attachIdentities([digest, found("pm-notice"), found("nexus-stuck-watch")], ids);
    expect(byJob.get("systemd:pm-notice.timer")?.name).toBe("pm-notice");
    expect(byJob.get("systemd:nexus-stuck-watch.timer")?.name).toBe("stuck-watch");
    expect(byJob.get(digest.id)?.name).toBe("x");
    expect(unattached.map(i => i.name)).toEqual(["loose"]);
  });

  it("words the CLI as nexus admin scripts and the last seen time", () => {
    expect(scriptsCli("list")).toBe("nexus admin scripts list");
    expect(scriptsCli("revoke", "pm-notice")).toBe("nexus admin scripts revoke pm-notice");
    expect(scriptsCli("show", "my script")).toBe("nexus admin scripts show 'my script'");
    expect(seenAgo(NOW - 2 * MIN, NOW)).toBe("2 min");
    expect(seenAgo(NOW - 3 * 3_600_000, NOW)).toBe("3 h");
    expect(seenAgo(null, NOW)).toBe("Not seen yet");
    expect(seenText(null, NOW)).toBe("Not seen yet");
    expect(seenText(NOW - 2 * MIN, NOW)).toBe("Seen 2 min");
  });
});

describe("script identities: Jobs page", () => {
  it("renders identities from real data on the table and found rows, with Changed, Revoked and loose scripts", async () => {
    setup();
    const row = await screen.findByRole("button", { name: "Inspect Nightly digest" });
    await waitFor(() => expect(within(row).getByText("Script · nightly-digest · System")).toBeTruthy());
    expect(within(row).getByText("Revoked")).toBeTruthy();
    const panel = foundPanel();
    expect(panel.getByText("stuck-watch · System")).toBeTruthy();
    expect(panel.getAllByText("Owned by Supervisor · Seen 2 min").length).toBeGreaterThan(0);
    expect(panel.getByText("Changed")).toBeTruthy();
    expect(panel.getByText("/home/e/bin/orphan.py")).toBeTruthy();
    expect(panel.getByRole("button", { name: "Revoke pm-notice" })).toBeTruthy();
    expect(panel.getByRole("button", { name: "Adopt PM notice" })).toBeTruthy();
  });

  it("Revoke confirms with the CLI command, calls the real command and updates the row to Restore", async () => {
    const { invoke } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Revoke pm-notice" }));
    const page = within(await screen.findByRole("dialog", { name: "Revoke pm-notice?" }));
    expect(page.getByText("nexus admin scripts revoke pm-notice")).toBeTruthy();
    expect(page.getByText(/The timer keeps firing/)).toBeTruthy();
    fireEvent.click(page.getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("system_identity_revoke", {
        name: "pm-notice",
        expectedGatewayUrl: "http://127.0.0.1:4100",
        expectedSourceGeneration: "gen-local",
      }),
    );
    expect(await screen.findByRole("button", { name: "Restore pm-notice" })).toBeTruthy();
    expect(screen.getByText("Revoked pm-notice.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore pm-notice" }));
    const restore = within(await screen.findByRole("dialog", { name: "Restore pm-notice?" }));
    expect(restore.getByText("nexus admin scripts restore pm-notice")).toBeTruthy();
    fireEvent.click(restore.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("system_identity_restore", {
        name: "pm-notice",
        expectedGatewayUrl: "http://127.0.0.1:4100",
        expectedSourceGeneration: "gen-local",
      }),
    );
    expect(await screen.findByRole("button", { name: "Revoke pm-notice" })).toBeTruthy();
  });

  it("Keep leaves the identity alone", async () => {
    const { invoke } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Revoke stuck-watch" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Revoke stuck-watch?" })).getByRole("button", { name: "Keep" }));
    expect(await screen.findByRole("button", { name: "Revoke stuck-watch" })).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());
  });

  it("search finds a script by its identity name, and Needs attention keeps changed and revoked scripts", async () => {
    setup();
    await screen.findByText("stuck-watch · System");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search jobs" }), { target: { value: "stuck-watch" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Inspect Nightly digest" })).toBeNull());
    expect(screen.getByRole("button", { name: "Inspect Stuck watch" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Inspect PM notice" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search jobs" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    expect(screen.getByRole("button", { name: "Inspect Nightly digest" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Inspect PM notice" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Inspect Stuck watch" })).toBeNull();
  });

  it("the job page shows the identity, CLI, fingerprint history and activity; Use elsewhere is not available yet", async () => {
    setup();
    await screen.findByText("Changed");
    fireEvent.click(screen.getByRole("button", { name: "Inspect PM notice" }));
    const page = within(await screen.findByRole("region", { name: "Inspect PM notice" }));
    expect(page.getByText("Seen 2 min", { exact: false })).toBeTruthy();
    const elsewhere = page.getByRole("button", { name: "Use elsewhere" }) as HTMLButtonElement;
    expect(elsewhere.disabled).toBe(true);
    expect(elsewhere.title).toBe("Not available yet");
    fireEvent.click(page.getAllByRole("button", { name: "CLI" })[0]!);
    expect(page.getByText("nexus admin scripts show pm-notice")).toBeTruthy();
    expect(page.getByText("/home/e/bin/pm-notice.py")).toBeTruthy();
    expect(page.getByText("9c2e41d7…")).toBeTruthy();
    expect(page.getByText("a1f30b52…")).toBeTruthy();
    expect(page.getByText("Script changed")).toBeTruthy();
    expect(page.getByText("First run")).toBeTruthy();
    expect(page.getByRole("button", { name: "Revoke pm-notice" })).toBeTruthy();
  });

  it("the masthead CLI shows nexus admin scripts list", async () => {
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "CLI" }));
    expect(screen.getByText("nexus admin scripts list")).toBeTruthy();
  });

  it("a Nexus without script identities says so and offers no Revoke", async () => {
    setup({ unavailable: true });
    expect(await screen.findByText("Script identities: Not available yet on this Nexus.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
    expect(screen.queryByText(/· System/)).toBeNull();
  });

  it("search filters the scheduled and machine lists together, with one empty state only when both are empty", async () => {
    setup();
    await screen.findByText("Changed");
    const search = screen.getByRole("searchbox", { name: "Search jobs" });
    fireEvent.change(search, { target: { value: "pm" } });
    expect(screen.getByRole("button", { name: "Inspect PM notice" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Inspect Stuck watch" })).toBeNull();
    expect(screen.queryByText("No jobs match.")).toBeNull();
    expect(screen.queryByRole("list", { name: "Scheduled jobs" })).toBeNull();
    fireEvent.change(search, { target: { value: "zzzz" } });
    expect(screen.getAllByText("No jobs match.")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: /Found on this machine/ })).toBeNull();
  });

  it("counts machine scripts in the type strip and the Scripts type hides watchers", async () => {
    setup();
    await screen.findByText("Changed");
    const strip = within(screen.getByRole("group", { name: "Filter by kind" }));
    fireEvent.click(strip.getByRole("button", { name: "Scripts 3" }));
    expect(screen.getByRole("button", { name: "Inspect Nightly digest" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Inspect PM notice" })).toBeTruthy();
  });

  it("Needs attention with no matching scheduled job still says No jobs match, not No jobs yet", async () => {
    let calls = 0;
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") return { loops: [{ ...digest, attention: null }], candidates: [], scheduler: "systemd", companion_ready: true };
      if (verb === "loops_history") return { entries: [] };
      calls += 1;
      return {};
    });
    const ui = makeSdkIdentitiesUi(
      () => [identity("orphan", { state: "revoked" })],
      invoke as LoopsBackend["invoke"],
      { omitShow: true },
    );
    render(<LoopsPage backend={{ invoke } as LoopsBackend} ui={ui} />);
    await screen.findByText("orphan");
    fireEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search jobs" }), { target: { value: "digest" } });
    expect(screen.getByText("No jobs match.")).toBeTruthy();
    expect(screen.queryByText("No jobs yet.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("button", { name: "Inspect Nightly digest" })).toBeTruthy();
    expect(calls).toBe(0);
  });

  it("opens the inspector beside the list and the row menu offers Revoke", async () => {
    const { invoke } = setup();
    await screen.findByText("Changed");
    fireEvent.click(screen.getByRole("button", { name: "Inspect Nightly digest" }));
    expect(await screen.findByRole("region", { name: "Inspect Nightly digest" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Scheduled jobs" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close inspector" }));
    expect(screen.queryByRole("region", { name: "Inspect Nightly digest" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());
  });

  it("reads script identities through ScriptIdentity over ctx.nexus.connect() without Gateway reads", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const sdkMethods: string[] = [];
    const listeners = new Set<() => void>();
    let snap = {
      status: { connected: false, gatewayUrl: "" },
      sourceEpoch: 1,
      gatewayOffline: true,
    };
    const connect = vi.fn(async () => {
      const controller = new AbortController();
      return {
        nodeId: "node-local",
        generation: "grant-scripts",
        daemonBootId: "boot-scripts",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as {
              method: string;
              params: Record<string, unknown>;
            };
            sdkMethods.push(call.method);
            if (call.method === "local.system.list") {
              return encoder.encode(
                JSON.stringify([
                  {
                    agentId: "a_pm_notice",
                    name: "pm-notice",
                    owner: "Supervisor",
                    state: "active",
                    fingerprint: { path: "/usr/local/bin/pm-notice.py", sha256: "9c2e41d7aa55" },
                    lastSeenAt: NOW - 2 * MIN,
                    createdAt: NOW - 20 * 86_400_000,
                  },
                ]),
              );
            }
            if (call.method === "local.system.show" && call.params.name === "pm-notice") {
              return encoder.encode(
                JSON.stringify({
                  agentId: "a_pm_notice",
                  name: "pm-notice",
                  owner: "Supervisor",
                  state: "active",
                  fingerprint: { path: "/usr/local/bin/pm-notice.py", sha256: "9c2e41d7aa55" },
                  lastSeenAt: NOW - 2 * MIN,
                  createdAt: NOW - 20 * 86_400_000,
                  activity: [
                    { event: "tier_set", at: NOW - 10 * 86_400_000, from: "agent" },
                    {
                      event: "fingerprint_changed",
                      at: NOW - 3 * 3_600_000,
                      from: { path: "/usr/local/bin/pm-notice.py", sha256: "a1f30b52ffee" },
                    },
                  ],
                }),
              );
            }
            throw new Error(`unexpected local query ${call.method}`);
          },
        },
      };
    });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return { loops: [digest], candidates: [found("pm-notice")], scheduler: "systemd", companion_ready: true };
      }
      if (verb === "loops_history") return { entries: [] };
      throw new Error(`unexpected Gateway invoke ${verb}`);
    });
    const nexus = { connect };
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => void listeners.delete(fn);
        },
      },
      ctx: {
        backend: { invoke },
        nexus,
      },
    } as unknown as NexusUi;

    const store = new ScriptIdentitiesStore(
      createLegacyScriptIdentitiesAdapter({ invoke } as LoopsBackend, ui),
    );
    const unsub = store.subscribe(() => undefined);
    try {
      store.ensureLoaded();
      await waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
      expect(store.getSnapshot().identities).toHaveLength(1);
      expect(store.getSnapshot().identities[0]?.name).toBe("pm-notice");
      expect(store.getSnapshot().identities[0]?.activity).toEqual([
        { event: "tier_set", at: NOW - 10 * 86_400_000 },
        {
          event: "fingerprint_changed",
          at: NOW - 3 * 3_600_000,
          from: { path: "/usr/local/bin/pm-notice.py", sha256: "a1f30b52ffee" },
        },
      ]);
      expect(sdkMethods).toEqual(["local.system.list", "local.system.show"]);
      expect(invoke).not.toHaveBeenCalledWith("system_identities_list", expect.anything());
      expect(invoke).not.toHaveBeenCalledWith("system_identity_show", expect.anything());

      // Switching to a remote machine while an in-flight local refresh is pending clears rows immediately.
      let releaseStaleLocal!: () => void;
      const stalledConnect = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          releaseStaleLocal = resolve;
        });
        return connect();
      });
      nexus.connect = stalledConnect;
      store.invalidate();
      await waitFor(() => expect(releaseStaleLocal).toBeDefined());
      expect(store.getSnapshot().identities).toHaveLength(1);

      snap = {
        status: { connected: true, gatewayUrl: "https://remote.example.com" },
        sourceEpoch: 2,
        gatewayOffline: false,
      };
      for (const fn of listeners) fn();
      // Previous local script rows must vanish immediately on source switch, before old inFlight resolves.
      expect(store.getSnapshot().identities).toEqual([]);
      releaseStaleLocal();
      await waitFor(() => expect(store.getSnapshot().status).toBe("unsupported"));
      expect(store.getSnapshot().identities).toEqual([]);
      nexus.connect = connect;
    } finally {
      unsub();
      store.dispose();
    }

    // Revoke/restore commands reject with zero Gateway invokes when Gateway is off or remote,
    // and send expectedGatewayUrl + expectedSourceGeneration when local Gateway is connected.
    snap = {
      status: { connected: false, gatewayUrl: "" },
      sourceEpoch: 3,
      gatewayOffline: true,
    };
    const offlineMutation = await setScriptIdentityState(
      { invoke } as LoopsBackend,
      "pm-notice",
      "revoke",
      ui,
    );
    expect(offlineMutation.ok).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());

    // Classic LoopsPage reads identities via ctx.nexus.connect() when Gateway is off and hides/disables Revoke.
    render(<LoopsPage backend={{ invoke } as LoopsBackend} ui={ui} />);
    await waitFor(() => expect(foundPanel().getByText("Changed")).toBeTruthy());
    expect(foundPanel().queryByRole("button", { name: "Revoke pm-notice" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("system_identities_list");
    expect(invoke).not.toHaveBeenCalledWith("system_identity_show", expect.anything());

    // When local HTTP Gateway is online, revoke forwards expectedGatewayUrl and expectedSourceGeneration.
    const mutateInvoke = vi.fn(async () => ({ name: "pm-notice", state: "revoked" }));
    const localGatewayUi = {
      store: {
        getSnapshot: () => ({
          status: {
            connected: true,
            gatewayUrl: "http://127.0.0.1:4100",
            localGatewayUrl: "http://127.0.0.1:4100",
            nodeId: "node-local",
            sourceGeneration: "gen-local-1",
          },
          sourceEpoch: 4,
          gatewayOffline: false,
        }),
        subscribe: () => () => undefined,
      },
      bridgeAgents: { nodeId: () => "node-local" },
      ctx: { backend: { invoke: mutateInvoke }, nexus: { connect } },
    } as unknown as NexusUi;
    const onlineMutation = await setScriptIdentityState(
      { invoke: mutateInvoke } as LoopsBackend,
      "pm-notice",
      "revoke",
      localGatewayUi,
    );
    expect(onlineMutation.ok).toBe(true);
    expect(mutateInvoke).toHaveBeenCalledWith("system_identity_revoke", {
      name: "pm-notice",
      expectedGatewayUrl: "http://127.0.0.1:4100",
      expectedSourceGeneration: "gen-local-1",
    });
  });

  it("cancels an open Revoke confirmation when sourceGeneration switches to a replacement identity with the same name", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const listeners = new Set<() => void>();
    const loadedAgentIds: string[] = [];
    let currentAgentId = "a_script_a";
    let snap = {
      status: {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        localGatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node-local",
        sourceGeneration: "gen-a",
      },
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const connect = vi.fn(async () => {
      const controller = new AbortController();
      return {
        nodeId: "node-local",
        generation: "grant-gen",
        daemonBootId: "boot-gen",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as { method: string; params: Record<string, unknown> };
            const row = {
              agentId: currentAgentId,
              name: "pm-notice",
              owner: "Supervisor",
              state: "active",
              fingerprint: { path: "/usr/local/bin/pm-notice.py", sha256: "9c2e41d7aa55" },
              lastSeenAt: NOW - 2 * MIN,
              createdAt: NOW - 20 * 86_400_000,
            };
            if (call.method === "local.system.list") {
              return encoder.encode(JSON.stringify([row]));
            }
            if (call.method === "local.system.show" && call.params.name === "pm-notice") {
              loadedAgentIds.push(row.agentId);
              return encoder.encode(JSON.stringify({ ...row, activity: [] }));
            }
            throw new Error(`unexpected ${call.method}`);
          },
        },
      };
    });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return { loops: [digest], candidates: [found("pm-notice")], scheduler: "systemd", companion_ready: true };
      }
      if (verb === "loops_history") return { entries: [] };
      if (verb === "system_identity_revoke") return { name: "pm-notice", state: "revoked" };
      throw new Error(`unexpected ${verb}`);
    });
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => void listeners.delete(fn);
        },
      },
      ctx: { backend: { invoke }, nexus: { connect } },
    } as unknown as NexusUi;

    render(<LoopsPage backend={{ invoke } as LoopsBackend} ui={ui} />);
    await waitFor(() => expect(loadedAgentIds).toContain("a_script_a"));
    const revokeBtn = await screen.findByRole("button", { name: "Revoke pm-notice" });
    fireEvent.click(revokeBtn);
    const dialogA = await screen.findByRole("dialog", { name: "Revoke pm-notice?" });

    // Even if Confirm is clicked synchronously after sourceGeneration flips before React re-renders,
    // dispatch must verify original source/pin and refuse with zero mutations on B.
    currentAgentId = "a_script_b";
    snap = {
      ...snap,
      status: {
        ...snap.status,
        sourceGeneration: "gen-b",
      },
    };
    fireEvent.click(within(dialogA).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Revoke pm-notice?" })).toBeNull());
    expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());

    // Emit the source switch inside act so B loads before opening Revoke on B, then switch to C.
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await waitFor(() => expect(loadedAgentIds).toContain("a_script_b"));
    const revokeBtnB = await screen.findByRole("button", { name: "Revoke pm-notice" });
    fireEvent.click(revokeBtnB);
    expect(await screen.findByRole("dialog", { name: "Revoke pm-notice?" })).toBeTruthy();

    currentAgentId = "a_script_c";
    snap = {
      ...snap,
      status: {
        ...snap.status,
        sourceGeneration: "gen-c",
      },
    };
    await act(async () => {
      for (const fn of listeners) fn();
    });

    // Confirmation dialog must cancel immediately and stay closed after C loads, with zero mutations.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Revoke pm-notice?" })).toBeNull());
    await waitFor(() => expect(loadedAgentIds).toContain("a_script_c"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Revoke pm-notice" })).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: "Revoke pm-notice?" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());
  });

  it("refuses local SDK script identity reads and mutations for connected or offline loopback tunnels", async () => {
    const tunnel = "http://127.0.0.1:14100";
    const status = {
      connected: true,
      configured: true,
      gatewayUrl: tunnel,
      offlineGatewayUrl: "",
      localGatewayUrl: null as string | null,
      nodeId: "n_remote",
      sourceGeneration: "gen-tunnel",
    };
    const snap = { status, gatewayOffline: false, sourceEpoch: 1 };
    const connect = vi.fn();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return { loops: [digest], candidates: [found("pm-notice")], scheduler: "systemd", companion_ready: true };
      }
      if (verb === "loops_history") return { entries: [] };
      throw new Error(`unexpected ${verb}`);
    });
    const ui = {
      store: { getSnapshot: () => snap, subscribe: () => () => undefined },
      bridgeAgents: { nodeId: () => "n_local" },
      ctx: { backend: { invoke }, nexus: { connect } },
    } as unknown as NexusUi;

    const store = new ScriptIdentitiesStore(
      createLegacyScriptIdentitiesAdapter({ invoke } as LoopsBackend, ui),
    );
    const unsub = store.subscribe(() => undefined);
    try {
      store.ensureLoaded();
      await waitFor(() => expect(store.getSnapshot().status).toBe("unsupported"));
      expect(store.getSnapshot().identities).toEqual([]);
      expect(connect).not.toHaveBeenCalled();

      // Mutation over the loopback tunnel must also be refused with zero invokes.
      const res = await setScriptIdentityState({ invoke } as LoopsBackend, "pm-notice", "revoke", ui);
      expect(res.ok).toBe(false);
      expect(invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());

      // Offline loopback tunnel keeps its offlineGatewayUrl and must not fall back to local SDK.
      status.connected = false;
      status.configured = false;
      status.gatewayUrl = "";
      status.offlineGatewayUrl = tunnel;
      status.nodeId = "";
      snap.gatewayOffline = true;
      snap.sourceEpoch = 2;
      store.invalidate();
      await waitFor(() => expect(store.getSnapshot().status).toBe("unsupported"));
      expect(store.getSnapshot().identities).toEqual([]);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      unsub();
      store.dispose();
    }
  });

  it("blocks script identity reads and mutations during authority replacement, status retry, held connect, and lost bridge discovery, then recovers on same source", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const remembered = "http://127.0.0.1:14100";
    const status = {
      connected: true,
      configured: true,
      recordingMode: "bridge",
      gatewayUrl: remembered,
      offlineGatewayUrl: "",
      localGatewayUrl: remembered as string | null,
      nodeId: "n_local",
      sourceGeneration: "gen-bridge",
    };
    const snap = {
      status,
      gatewayOffline: false,
      statusRetryPending: false,
      sourceEpoch: 1,
    };
    const storeSource = {
      replacingPublishedAuthority: false,
      getSnapshot: () => snap,
      subscribe: () => () => undefined,
    };
    const sdkMethods: string[] = [];
    let holdConnect = false;
    let releaseConnect: (() => void) | null = null;
    const connect = vi.fn(async () => {
      if (holdConnect) {
        holdConnect = false;
        await new Promise<void>((resolve) => {
          releaseConnect = resolve;
        });
      }
      const controller = new AbortController();
      return {
        nodeId: "n_local",
        generation: "grant-transient",
        daemonBootId: "boot-transient",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as { method: string };
            sdkMethods.push(call.method);
            return encoder.encode(JSON.stringify([]));
          },
        },
      };
    });
    const invoke = vi.fn(async () => ({ name: "pm-notice", state: "revoked" }));
    const ui = {
      store: storeSource,
      bridgeAgents: { nodeId: () => "n_local" },
      ctx: { backend: { invoke }, nexus: { connect } },
    } as unknown as NexusUi;

    // 1. Bridge mode with live matching discovery allows mutations; dropping discovery blocks them even at the remembered URL.
    expect(isLocalScriptIdentityTarget(ui)).toBe(true);
    expect(canMutateScriptIdentities(ui)).toBe(true);
    status.localGatewayUrl = null;
    expect(canMutateScriptIdentities(ui)).toBe(false);
    expect((await setScriptIdentityState({ invoke } as LoopsBackend, "pm-notice", "revoke", ui)).ok).toBe(false);
    expect((await setScriptIdentityState({ invoke } as LoopsBackend, "pm-notice", "restore", ui)).ok).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    // Same-source discovery recovery re-enables mutations.
    status.localGatewayUrl = remembered;
    expect(canMutateScriptIdentities(ui)).toBe(true);

    // 2. Stage 1 authority replacement with retired connected local status blocks both target and mutation.
    storeSource.replacingPublishedAuthority = true;
    expect(isLocalScriptIdentityTarget(ui)).toBe(false);
    expect(canMutateScriptIdentities(ui)).toBe(false);
    expect((await readScriptIdentitiesOverSdk(ui)).supported).toBe(false);
    expect((await setScriptIdentityState({ invoke } as LoopsBackend, "pm-notice", "revoke", ui)).ok).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    storeSource.replacingPublishedAuthority = false;

    // 3. Failed status discovery (statusRetryPending with unconfigured blank status) blocks local reads and writes.
    const retryStatus = {
      connected: false,
      configured: false,
      recordingMode: "gateway",
      gatewayUrl: "",
      offlineGatewayUrl: "",
      localGatewayUrl: null as string | null,
      nodeId: "",
      sourceGeneration: "",
    };
    snap.status = retryStatus;
    snap.statusRetryPending = true;
    expect(isLocalScriptIdentityTarget(ui)).toBe(false);
    expect(canMutateScriptIdentities(ui)).toBe(false);
    expect((await readScriptIdentitiesOverSdk(ui)).supported).toBe(false);
    expect(connect).not.toHaveBeenCalled();

    // 4. Held connect followed by statusRetryPending with NO selected node must NOT dispatch listDetailed.
    snap.statusRetryPending = false;
    holdConnect = true;
    const heldRead = readScriptIdentitiesOverSdk(ui);
    await waitFor(() => expect(releaseConnect).not.toBeNull());
    snap.statusRetryPending = true;
    releaseConnect!();
    expect((await heldRead).supported).toBe(false);
    expect(sdkMethods).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();

    // Same-source recovery after retry clears restores reads and mutations.
    snap.status = status;
    snap.statusRetryPending = false;
    expect(isLocalScriptIdentityTarget(ui)).toBe(true);
    expect(canMutateScriptIdentities(ui)).toBe(true);
    expect((await readScriptIdentitiesOverSdk(ui)).supported).toBe(true);
    expect(sdkMethods).toEqual(["local.system.list"]);
  });
});
