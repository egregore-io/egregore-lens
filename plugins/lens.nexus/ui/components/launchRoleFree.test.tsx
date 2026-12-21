// @vitest-environment jsdom
// All Nexus launch surfaces stay role-free (omit Role / project-role
// UI and omit `role` from `agent_launch`), and Join channels on boot runs only
// after launch succeeds with per-channel fault isolation.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusMember } from "../model";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import type { ProjectNexusUi } from "../ProjectNexusIntegration";
import { LaunchAgentForm } from "./LaunchAgentForm";
import { NewAgentModal } from "./NewAgentModal";
import { NewAgentView } from "./NewAgentPage";
import { ProjectAgentLauncher } from "./ProjectAgentLauncher";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";

function makeSnapshot(overrides: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: GATEWAY,
      sourceGeneration: "gen-1",
      writeAuthenticated: true,
    },
    sourceEpoch: 0,
    rosterEpoch: 0,
    threads: [
      { name: "egregore-lens", threadId: "th_1", members: ["watcher"], lastAt: 100 },
      { name: "nexus-project", threadId: "th_2", members: [], lastAt: 90 },
      { name: "ops-alerts", threadId: "th_3", members: [], lastAt: 80 },
    ],
    members: [],
    runtimes: [],
    avatars: new Map(),
    errors: {},
    loading: false,
    ...overrides,
  } as unknown as NexusSnapshot;
}

function makeUi(overrides: Partial<NexusSnapshot> = {}) {
  const snapshot = makeSnapshot(overrides);
  const invoke = vi.fn().mockResolvedValue({ name: "a_sender", sessionId: "s_sender" });
  const addThreadMember = vi.fn().mockResolvedValue(undefined);
  const openAgentSession = vi.fn();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh,
      replacingPublishedAuthority: false,
    },
    ctx: {
      backend: { invoke },
      fail: vi.fn(),
      nav: { openSurface: vi.fn() },
    },
    archivedThreadNames: () => new Set<string>(),
    addThreadMember,
    openAgentSession,
  } as unknown as NexusUi;
  return { ui, snapshot, invoke, addThreadMember, openAgentSession, refresh };
}

describe("Nexus launch surfaces omit Role and project-role info", () => {
  it("LaunchAgentForm renders no Role field and omits role from agent_launch", async () => {
    const { ui, invoke } = makeUi();
    const onLaunched = vi.fn();
    render(<LaunchAgentForm ui={ui} onLaunched={onLaunched} />);

    expect(screen.queryByLabelText(/Role/i)).toBeNull();
    expect(document.body.textContent).not.toMatch(/project role/i);

    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "sender" } });
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() => expect(onLaunched).toHaveBeenCalledWith({ name: "a_sender", sessionId: "s_sender" }));
    expect(invoke).toHaveBeenCalledTimes(1);
    const [verb, payload] = invoke.mock.calls[0]!;
    expect(verb).toBe("agent_launch");
    expect(payload).not.toHaveProperty("role");
  });

  it("ProjectAgentLauncher omits Role on Edit and Review, omits role from agent_launch, and isolates failed joins", async () => {
    let currentSnapshot = makeSnapshot();
    const invoke = vi.fn(async (_verb: string, _body?: Record<string, unknown>) => {
      const launchedMember: NexusMember = {
        agentId: "a_sender",
        name: "Sender",
        sessionId: "s_sender",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      };
      currentSnapshot = makeSnapshot({ members: [launchedMember] });
      return { name: "Sender", sessionId: "s_sender" };
    });
    const addThreadMember = vi
      .fn()
      .mockRejectedValueOnce(new Error("join rejected"))
      .mockResolvedValueOnce(undefined);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const actions = {
      add: vi.fn().mockResolvedValue({ status: "committed" }),
      remove: vi.fn(),
    };
    const ui = {
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: () => () => {},
        refresh,
        replacingPublishedAuthority: false,
      },
      ctx: { backend: { invoke }, fail: vi.fn() },
      archivedThreadNames: () => new Set<string>(),
      addThreadMember,
    } as unknown as ProjectNexusUi;

    render(
      <ProjectAgentLauncher
        ui={ui}
        snapshot={currentSnapshot}
        projectId="proj_1"
        pending={false}
        actions={actions}
        project={{
          projectName: "Atlas",
          folders: [{ id: "f1", label: "repo", path: "/repo" }],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Launch agent/i }));
    const dialog = await screen.findByRole("dialog");

    expect(within(dialog).queryByLabelText(/Role/i)).toBeNull();
    expect(dialog.textContent).not.toMatch(/project role/i);

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Sender" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /#egregore-lens/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /#nexus-project/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review launch" }));

    expect(within(dialog).queryByText("Role")).toBeNull();
    expect(dialog.textContent).not.toMatch(/project role/i);

    fireEvent.click(within(dialog).getByRole("button", { name: "Launch agent" }));

    await waitFor(() => expect(addThreadMember).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenCalledTimes(1);
    const [verb, payload] = invoke.mock.calls[0]!;
    expect(verb).toBe("agent_launch");
    expect(payload).not.toHaveProperty("role");
    expect(addThreadMember.mock.calls.map(([ch, who]) => [ch, who])).toEqual([
      ["egregore-lens", "Sender"],
      ["nexus-project", "Sender"],
    ]);
    expect(within(dialog).getByText("Agent launched")).toBeTruthy();
    expect(within(dialog).getByText(/#egregore-lens · Unconfirmed/)).toBeTruthy();
    expect(within(dialog).getByText(/#nexus-project · Joined/)).toBeTruthy();
  });

  it("ProjectAgentLauncher does not attempt channel joins when agent_launch fails", async () => {
    const { ui, snapshot, invoke, addThreadMember } = makeUi();
    invoke.mockRejectedValueOnce(new Error("daemon refused"));

    render(
      <ProjectAgentLauncher
        ui={ui as unknown as ProjectNexusUi}
        snapshot={snapshot}
        projectId="proj_1"
        pending={false}
        project={{
          projectName: "Atlas",
          folders: [{ id: "f1", label: "repo", path: "/repo" }],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Launch agent/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Sender" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /#egregore-lens/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review launch" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Launch agent" }));

    await within(dialog).findByRole("alert");
    expect(addThreadMember).not.toHaveBeenCalled();
  });
});

describe("Join channels on boot ordering and fault isolation", () => {
  it("NewAgentView does not join selected channels when launch fails", async () => {
    const { ui, invoke, addThreadMember, openAgentSession } = makeUi();
    invoke.mockRejectedValueOnce(new Error("name taken"));
    render(<NewAgentView ui={ui} />);

    expect(screen.queryByLabelText(/Role/i)).toBeNull();
    expect(document.body.textContent).not.toMatch(/project role/i);

    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "sender" } });
    fireEvent.click(screen.getByLabelText("#egregore-lens"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("name taken");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
    expect(addThreadMember).not.toHaveBeenCalled();
    expect(openAgentSession).not.toHaveBeenCalled();
  });

  it("NewAgentView continues joining remaining channels and opens the session when one join fails", async () => {
    const { ui, invoke, addThreadMember, openAgentSession, refresh } = makeUi();
    addThreadMember
      .mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    render(<NewAgentView ui={ui} />);

    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "sender" } });
    fireEvent.click(screen.getByLabelText("#egregore-lens"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    fireEvent.click(screen.getByLabelText("#ops-alerts"));
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() => expect(openAgentSession).toHaveBeenCalledWith("a_sender"));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
    expect(addThreadMember.mock.calls).toEqual([
      ["egregore-lens", "a_sender"],
      ["nexus-project", "a_sender"],
      ["ops-alerts", "a_sender"],
    ]);
    expect(invoke.mock.invocationCallOrder[0]!).toBeLessThan(
      addThreadMember.mock.invocationCallOrder[0]!,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("NewAgentModal does not join selected channels when launch fails", async () => {
    const { ui, invoke, addThreadMember } = makeUi();
    invoke.mockRejectedValueOnce(new Error("gateway error"));
    const onLaunched = vi.fn();
    render(<NewAgentModal ui={ui} onClose={vi.fn()} onLaunched={onLaunched} />);

    expect(screen.queryByLabelText(/Role/i)).toBeNull();
    expect(document.body.textContent).not.toMatch(/project role/i);

    fireEvent.click(screen.getByRole("button", { name: "+ Join channels on boot" }));
    fireEvent.click(screen.getByRole("button", { name: "#egregore-lens" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "sender" } });
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("gateway error");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
    expect(addThreadMember).not.toHaveBeenCalled();
    expect(onLaunched).not.toHaveBeenCalled();
  });

  it("NewAgentModal continues joining remaining channels and hands off the session when one join fails", async () => {
    const { ui, invoke, addThreadMember, refresh } = makeUi();
    addThreadMember
      .mockRejectedValueOnce(new Error("channel locked"))
      .mockResolvedValueOnce(undefined);
    const onLaunched = vi.fn();
    render(<NewAgentModal ui={ui} onClose={vi.fn()} onLaunched={onLaunched} />);

    fireEvent.click(screen.getByRole("button", { name: "+ Join channels on boot" }));
    fireEvent.click(screen.getByRole("button", { name: "#egregore-lens" }));
    fireEvent.click(screen.getByRole("button", { name: "#nexus-project" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "sender" } });
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() => expect(onLaunched).toHaveBeenCalledWith("a_sender"));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
    expect(addThreadMember.mock.calls).toEqual([
      ["egregore-lens", "a_sender"],
      ["nexus-project", "a_sender"],
    ]);
    expect(invoke.mock.invocationCallOrder[0]!).toBeLessThan(
      addThreadMember.mock.invocationCallOrder[0]!,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
