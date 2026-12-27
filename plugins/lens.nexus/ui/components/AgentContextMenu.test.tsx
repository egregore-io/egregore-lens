// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNexusSnapshot } from "../hooks";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { AgentContextMenuContent, AgentLifecycleDialog, useAgentMenuActions } from "./AgentContextMenu";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives/overlays";

afterEach(cleanup);

function makeLiveUi({
  members,
  onDeleteAgent,
}: {
  members: () => Array<Record<string, unknown>>;
  onDeleteAgent: (name: string) => Promise<unknown>;
}) {
  const kv = new Map<string, unknown>();
  const fail = vi.fn();
  const invoke = vi.fn(async (verb: string, args?: { name?: string }) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: "http://g" };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "members") return { members: members() };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "observe_stop") return { ok: true };
    if (verb === "delete_agent") return onDeleteAgent(args?.name ?? "");
    return { ok: true };
  });
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: () => () => {} },
    fail,
  } as unknown as PluginContext;
  return { ui: new NexusUi(ctx), fail, invoke };
}

function AgentRailHarness({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const sourceKey = `${snapshot.status?.gatewayUrl ?? ""}\0${snapshot.sourceEpoch ?? 0}\0${snapshot.rosterEpoch ?? ""}`;
  const menu = useAgentMenuActions(ui, false, sourceKey);
  return (
    <div>
      {snapshot.members.map((member) => (
        <div key={`${member.agentId ?? "agent"}:${member.sessionId}`}>
          <span>{`${member.name}:${member.sessionId}`}</span>
          <button
            type="button"
            onClick={() => menu.startDelete(member)}
          >{`Delete ${member.name}`}</button>
        </div>
      ))}
      <AgentLifecycleDialog
        state={menu.agentLifecycle}
        onCancel={menu.cancelLifecycle}
        onConfirm={() => void menu.commitLifecycle()}
      />
    </div>
  );
}

describe("AgentContextMenu + NexusUi ghost delete", () => {
  it("treats 'That agent no longer exists' as success, removes the row, and prevents resurrection", async () => {
    const ghostOrbit = {
      agentId: "a_orbit",
      sessionId: "s_01234567008c29a1fce35b19805fb6d6",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    let serverMembers: Array<Record<string, unknown>> = [ghostOrbit];
    const { ui, fail } = makeLiveUi({
      members: () => serverMembers,
      onDeleteAgent: async () => {
        throw new Error("That agent no longer exists");
      },
    });
    await ui.store.refresh();

    render(<AgentRailHarness ui={ui} />);
    expect(
      screen.getByText("orbit:s_01234567008c29a1fce35b19805fb6d6"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete orbit" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));

    await vi.waitFor(() => {
      expect(
        screen.queryByText("orbit:s_01234567008c29a1fce35b19805fb6d6"),
      ).toBeNull();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fail).not.toHaveBeenCalled();

    await act(async () => {
      await ui.store.refresh();
    });
    expect(
      screen.queryByText("orbit:s_01234567008c29a1fce35b19805fb6d6"),
    ).toBeNull();

    serverMembers = [
      ghostOrbit,
      {
        agentId: "a_orbit_new",
        sessionId: "s_orbit_new",
        name: "orbit",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ];
    await act(async () => {
      await ui.store.refresh();
    });
    expect(screen.getByText("orbit:s_orbit_new")).toBeTruthy();
    expect(
      screen.queryByText("orbit:s_01234567008c29a1fce35b19805fb6d6"),
    ).toBeNull();
    ui.dispose();
  });

  it("shows the error and keeps the row on 403 forbidden or 502 bad gateway", async () => {
    const orbit = {
      agentId: "a_orbit",
      sessionId: "s_01234567008c29a1fce35b19805fb6d6",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const { ui, fail } = makeLiveUi({
      members: () => [orbit],
      onDeleteAgent: async () => {
        throw new Error("nexus gateway 403 on /api/v1/agents/a_orbit: forbidden");
      },
    });
    await ui.store.refresh();

    render(<AgentRailHarness ui={ui} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete orbit" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));

    expect(
      await screen.findByText(/Nexus rejected the action:.*403/i),
    ).toBeTruthy();
    expect(
      screen.getByText("orbit:s_01234567008c29a1fce35b19805fb6d6"),
    ).toBeTruthy();
    expect(fail).toHaveBeenCalledOnce();
    ui.dispose();
  });

  it("refuses to dispatch delete_agent for an ID-less member and surfaces an explicit error", async () => {
    const legacyOrbit = {
      agentId: null,
      sessionId: "s_legacy",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const { ui, invoke } = makeLiveUi({
      members: () => [legacyOrbit],
      onDeleteAgent: async () => ({ ok: true }),
    });
    await ui.store.refresh();

    render(<AgentRailHarness ui={ui} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete orbit" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));

    expect(
      await screen.findByText(/Cannot delete agent without a stable agent id/i),
    ).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("delete_agent", expect.anything());
    ui.dispose();
  });

  it("hides Rename, Kill, and Delete when remote is true even if callbacks are supplied", async () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Remote row</button>
        </ContextMenuTrigger>
        <AgentContextMenuContent
          remote
          onOpenInMain={vi.fn()}
          onOpenInRail={vi.fn()}
          onRename={vi.fn()}
          onKill={vi.fn()}
          onDelete={vi.fn()}
        />
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Remote row" }), {
      clientX: 20,
      clientY: 20,
    });
    expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open DM in rail" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Kill runtime" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete agent…" })).toBeNull();
  });

  it("offers Open <machine> in Settings for remote agents and invokes the callback with the node", async () => {
    const onOpenMachine = vi.fn();
    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Remote unreachable row</button>
        </ContextMenuTrigger>
        <AgentContextMenuContent
          remote
          remoteMachineNode="other-computer"
          onOpenMachineInSettings={onOpenMachine}
          onOpenInMain={vi.fn()}
        />
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Remote unreachable row" }), {
      clientX: 20,
      clientY: 20,
    });
    const item = await screen.findByRole("menuitem", { name: "Open other-computer in Settings" });
    fireEvent.click(item);
    expect(onOpenMachine).toHaveBeenCalledExactlyOnceWith("other-computer");
  });
});
