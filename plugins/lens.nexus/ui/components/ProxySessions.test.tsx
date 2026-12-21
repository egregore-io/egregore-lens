// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProxySessions } from "./NexusManagerPanels";

afterEach(cleanup);

const activity = {
  available: true, requestsTotal: 1284, errorsTotal: 0,
  points: Array.from({ length: 48 }, (_, i) => ({ start: `2026-12-16T${String(i >> 1).padStart(2, "0")}:${i % 2 ? "30" : "00"}:00Z`, count: i, errors: 0 })),
  routes: [{ sessionId: "s_designer", agentId: "a_designer", agentName: "Designer", harness: "codex", accountRef: "acc_studio",
    active: true, witnessed: true, startedAt: "2026-12-16T09:24:00", lastRequestAt: null, requestCount: 9, errorCount: 0 }],
};
const policy = {
  available: true, mode: "auto",
  workspaceTools: { mode: "local", summary: "Handled locally" },
  accountRouting: { mode: "launch", summary: "Bound at launch", immutablePerSession: true },
  secretRedaction: { enabled: true, bodyFreeTelemetry: true }, harnesses: [],
  rules: [{ id: "r1", title: "Session account", summary: "Routing follows the launch account.", readOnly: true }],
};
const props = (reply: (cmd: string) => unknown) => {
  const invoke = vi.fn(async (cmd: string) => reply(cmd));
  return {
    invoke,
    backend: { invoke } as never,
    runtimes: [], identities: new Map(), openIdentities: vi.fn(),
    accounts: [{ id: "acc_studio", label: "Studio" }] as never,
  };
};

describe("Proxy & tools", () => {
  it("shows today's request count, 48 bars, route rows and the read-only policy", async () => {
    const p = props((cmd) => (cmd === "admin_proxy_activity" ? activity : cmd === "admin_proxy_policy" ? policy : {}));
    render(<ProxySessions backend={p.backend} runtimes={p.runtimes} identities={p.identities} openIdentities={p.openIdentities} accounts={p.accounts} />);
    expect(await screen.findByText("1,284 requests")).toBeTruthy();
    expect(p.invoke).toHaveBeenCalledWith("admin_proxy_activity", { windowHours: 24, bucket: "30m" });
    expect(screen.getByTestId("nexus-proxy-bars").querySelectorAll("i")).toHaveLength(48);
    const route = screen.getByText("Designer → Studio").closest("[data-agent-id]") as HTMLElement;
    expect(within(route).getByText(/Started 09:24/)).toBeTruthy();
    expect(within(route).getByText("Active")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Handled locally")).toBeTruthy());
    fireEvent.click(screen.getByText("Policy details"));
    expect(within(screen.getByTestId("nexus-proxy-rules")).getByText("Session account")).toBeTruthy();
  });

  it("keeps totals and shows a route with no agent as a neutral session row", async () => {
    const mixed = { ...activity, routes: [
      activity.routes[0]!,
      { ...activity.routes[0]!, sessionId: "s_9f3c2a71e0", agentId: null, agentName: null, accountRef: null, active: false },
      { ...activity.routes[0]!, sessionId: null, agentId: null, agentName: null, harness: "claude", accountRef: null },
    ] };
    const p = props((cmd) => (cmd === "admin_proxy_activity" ? mixed : cmd === "admin_proxy_policy" ? policy : {}));
    const onOpenProfile = vi.fn();
    render(<ProxySessions backend={p.backend} runtimes={p.runtimes} identities={p.identities} openIdentities={p.openIdentities}
      accounts={p.accounts} onOpenProfile={onOpenProfile} />);
    expect(await screen.findByText("1,284 requests")).toBeTruthy();
    expect(screen.getByTestId("nexus-proxy-bars").querySelectorAll("i")).toHaveLength(48);
    const named = screen.getByText("Designer → Studio").closest("button") as HTMLElement;
    fireEvent.click(named);
    expect(onOpenProfile).toHaveBeenCalledWith("a_designer");
    const bySession = screen.getByText("Session 9f3c2a71 → Machine sign-in");
    expect(bySession.closest("button")).toBeNull();
    expect(bySession.closest("[data-agent-id]")).toBeNull();
    const byHarness = screen.getByText(/^Claude.* session → Machine sign-in$/);
    expect(byHarness.closest("button")).toBeNull();
    fireEvent.click(bySession);
    fireEvent.click(byHarness);
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/null/)).toBeNull();
  });

  it("keeps the not-available state when the Gateway refuses", async () => {
    const p = props(() => ({ available: false }));
    render(<ProxySessions backend={p.backend} runtimes={p.runtimes} identities={p.identities} openIdentities={p.openIdentities} accounts={p.accounts} />);
    await waitFor(() => expect(p.invoke).toHaveBeenCalledWith("admin_proxy_policy"));
    expect(screen.getByText("Request counts unavailable")).toBeTruthy();
    expect(screen.getByText("Not reported by this Gateway yet")).toBeTruthy();
  });
});
