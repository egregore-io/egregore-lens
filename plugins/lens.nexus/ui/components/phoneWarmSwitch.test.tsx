// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NexusStore, isRosterCurrentForAuthority, isThreadsCurrentForAuthority } from "../store";
import type { NexusUi } from "../runtime";
import type { PluginContext } from "../plugin-api";
import { resetNexusStatusCacheForTest, writeCachedFleetStatus } from "../nexusStatusCache";
import { makeRailSection } from "./RailSection";

const phone = vi.hoisted(() => ({ active: true }));
vi.mock("@/lib/phoneCache", async orig => ({
  ...await orig<typeof import("@/lib/phoneCache")>(),
  phoneCacheActive: () => phone.active,
}));

const gatewayUrl = "https://node.test";
const local = { name: "Lake", agentId: "a_lake", sessionId: "s_lake", agent: "codex",
  role: null, presence: "online", currentWork: null };

afterEach(() => {
  cleanup();
  resetNexusStatusCacheForTest();
  phone.active = true;
});

async function coldStart({ writeAuthenticated = true, failRoster = false } = {}) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const status = { configured: true, connected: true, writeAuthenticated, gatewayUrl,
    recordingMode: "gateway", localOperatorName: "operator", localOperatorProject: "default" };
  writeCachedFleetStatus(gatewayUrl, {
    members: [local, { ...local, name: "Remote", agentId: "a_remote", sessionId: "s_remote", node: "other" }],
    threads: [{ name: "general", threadId: "t_general", members: [], lastAt: 1 }], runtimes: [],
  }, "operator\0default");
  const ctx = {
    fail: vi.fn(),
    storage: { get: (_: string, fallback: unknown) => fallback },
    backend: { invoke: async (verb: string) => {
      if (verb === "status") return status;
      if (verb === "members") {
        await held;
        if (failRoster) throw Error("Members unavailable");
        return { members: [local] };
      }
      if (verb === "threads" && failRoster) throw Error("Threads unavailable");
      return { threads: [], runtimes: [] };
    } },
  } as unknown as PluginContext;
  const store = new NexusStore(ctx);
  const pending = store.refresh();
  await vi.waitFor(() => expect(store.cacheStatus).toEqual(status));
  const openConversation = vi.fn(), openAgentSession = vi.fn();
  const Rail = makeRailSection({ ctx, store, openConversation, openAgentSession,
    archivedThreadNames: () => new Set(), onArchiveChange: () => () => {},
  } as unknown as NexusUi);
  render(<Rail />);
  return { store, openConversation, openAgentSession, finish: () => act(async () => { release(); await pending; }) };
}

it("admits a display-only exact local phone switch while preserving the live roster gate", async () => {
  const { store, openConversation, openAgentSession, finish } = await coldStart();
  expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(false);
  expect(store.getSnapshot().status).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /general/ }));
  expect(openConversation).not.toHaveBeenCalled();
  const tap = () => fireEvent.click(screen.getByRole("button", { name: /Lake/ }));
  tap();
  expect(openConversation).toHaveBeenCalledWith("session", "Lake", {
    gatewayUrl, agentId: "a_lake", sessionId: "s_lake",
  }, { moveToRegion: true });
  expect(openAgentSession).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "New agent" }).hasAttribute("disabled")).toBe(true);
  phone.active = false;
  tap();
  expect(openConversation).toHaveBeenCalledOnce();
  phone.active = true;
  await finish();
  tap();
  expect(openAgentSession).toHaveBeenCalledOnce();
});

it("does not show a previous phone roster without live viewer proof", async () => {
  const { finish } = await coldStart({ writeAuthenticated: false });
  expect(screen.queryByRole("button", { name: /Lake/ })).toBeNull();
  await finish();
});

it("does not authorize cache-only rows even alongside a published epoch", async () => {
  const { store, finish } = await coldStart();
  const snapshot = store.getSnapshot();
  const cached = { ...snapshot, rosterEpoch: snapshot.sourceEpoch, status: store.cacheStatus };
  expect(isRosterCurrentForAuthority(cached)).toBe(false);
  expect(isThreadsCurrentForAuthority(cached)).toBe(false);
  await finish();
});

it("does not keep cached members or channels beside published status on roster failure", async () => {
  const { store, finish } = await coldStart({ failRoster: true });
  await finish();
  expect(store.getSnapshot()).toMatchObject({
    status: { connected: true }, members: [], threads: [], rosterEpoch: null,
  });
  expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(false);
});

it("retires cached phone rows when the viewer changes mid-read", async () => {
  const { store, finish } = await coldStart();
  act(() => store.noteAuthorityChange());
  expect(screen.queryByRole("button", { name: /Lake/ })).toBeNull();
  await finish();
});
