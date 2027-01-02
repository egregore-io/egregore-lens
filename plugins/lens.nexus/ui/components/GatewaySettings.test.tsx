// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NexusUi } from "../runtime";
import { GatewaySettings, isLocalGateway } from "./GatewaySettings";

afterEach(cleanup);

function makeUi(invoke: (cmd: string, data?: unknown) => Promise<unknown>, connected = true) {
  const snap = {
    members: [],
    threads: [],
    runtimes: [],
    gatewayOffline: !connected,
    status: { configured: true, connected, gatewayUrl: "http://127.0.0.1:4197" },
  };
  const openSurface = vi.fn();
  const ui = {
    ctx: { backend: { invoke: vi.fn(invoke) }, nav: { openSurface } },
    store: { getSnapshot: () => snap, subscribe: () => () => {} },
    suggestedIdentityName: () => null,
    completeFirstBoot: vi.fn().mockResolvedValue(null),
  } as unknown as NexusUi;
  return { ui, openSurface };
}

it("names the local machine, tests without saving and reports latency", async () => {
  const { ui } = makeUi(async (cmd) => {
    if (cmd === "links_list") return { node: "workstation", links: [] };
    if (cmd === "gateway_probe") return { reachable: true, latencyMs: 24 };
    throw new Error(`unexpected ${cmd}`);
  });
  const onSetGateway = vi.fn().mockResolvedValue(undefined);
  render(<GatewaySettings ui={ui} onSetGateway={onSetGateway} onDevices={vi.fn()} />);
  expect(await screen.findByText("Connected to workstation")).toBeTruthy();
  expect(screen.getByText("Local gateway")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText("Gateway reachable")).toBeTruthy();
  expect(screen.getByText("24 ms")).toBeTruthy();
  expect(screen.getByText(/Last response 24 ms ago\./)).toBeTruthy();
  expect(onSetGateway).not.toHaveBeenCalled();
  expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("gateway_probe", { url: "http://127.0.0.1:4197" });
});

it("shows the not-available state when the probe command is missing, and saves a custom address", async () => {
  const { ui, openSurface } = makeUi(async (cmd) => {
    if (cmd === "links_list") return { node: null, links: [] };
    throw new Error("unknown command 'gateway_probe'");
  });
  const onSetGateway = vi.fn().mockResolvedValue(undefined);
  const onDevices = vi.fn();
  render(<GatewaySettings ui={ui} onSetGateway={onSetGateway} onDevices={onDevices} />);
  fireEvent.change(screen.getByLabelText("Discovery"), { target: { value: "custom" } });
  fireEvent.change(screen.getByLabelText("Gateway address"), { target: { value: "http://studio:4100" } });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText(/Testing without saving isn't available/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onSetGateway).toHaveBeenCalledWith("http://studio:4100"));
  expect(await screen.findByText("Gateway address saved.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Discovery"), { target: { value: "auto" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onSetGateway).toHaveBeenLastCalledWith(null));

  fireEvent.click(screen.getByRole("button", { name: /Remote access/ }));
  expect(onDevices).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Reconnect/ }));
  expect(openSurface).not.toHaveBeenCalledWith("nexus", { view: "dashboard", signin: "1" }, { title: "Nexus" });
  expect(screen.getByTestId("nexus-setup")).toBeTruthy();
  fireEvent.click(screen.getByTestId("nexus-setup-passkey"));
  expect(screen.queryByTestId("nexus-setup")).toBeNull();
  expect(openSurface).toHaveBeenCalledWith("nexus", { view: "devices", page: "signup" }, { title: "Nexus" });
  expect(onDevices).toHaveBeenCalledTimes(1);
});

it("does not queue or restore the sign-in wizard across uncached offline or disconnect", () => {
  let snap = {
    members: [],
    threads: [],
    runtimes: [],
    gatewayOffline: false,
    status: { configured: true, connected: false, gatewayUrl: "http://127.0.0.1:4197" },
  };
  const listeners = new Set<() => void>();
  const openSurface = vi.fn();
  const ui = {
    ctx: { backend: { invoke: vi.fn(async () => ({ node: null, links: [] })) }, nav: { openSurface } },
    store: {
      getSnapshot: () => snap,
      subscribe: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    suggestedIdentityName: () => null,
    completeFirstBoot: vi.fn().mockResolvedValue(null),
  } as unknown as NexusUi;
  const setConnected = (connected: boolean) => {
    act(() => {
      snap = { ...snap, gatewayOffline: false, status: { ...snap.status, connected } };
      for (const cb of listeners) cb();
    });
  };
  const { rerender } = render(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  // Uncached offline (gatewayOffline=false, status.connected=false)
  const reconnect = screen.getByRole("button", { name: /Reconnect/ });
  expect((reconnect as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(reconnect);
  expect(screen.queryByTestId("nexus-setup")).toBeNull();
  setConnected(true);
  rerender(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  expect(screen.queryByTestId("nexus-setup")).toBeNull();

  // Open while connected, disconnect (gatewayOffline=false, status.connected=false), then reconnect
  fireEvent.click(screen.getByRole("button", { name: /Reconnect/ }));
  expect(screen.getByTestId("nexus-setup")).toBeTruthy();
  setConnected(false);
  rerender(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  expect(screen.queryByTestId("nexus-setup")).toBeNull();
  setConnected(true);
  rerender(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  expect(screen.queryByTestId("nexus-setup")).toBeNull();
});

it("shows the offline lead and tells local from remote Gateways", () => {
  expect(isLocalGateway("http://localhost:4100")).toBe(true);
  expect(isLocalGateway("bridge://local")).toBe(true);
  expect(isLocalGateway("bridge://other")).toBe(false);
  expect(isLocalGateway("bridge://local/extra")).toBe(false);
  expect(isLocalGateway("https://studio.example:4100")).toBe(false);
  const { ui } = makeUi(async () => ({ node: null, links: [] }), false);
  render(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  expect(screen.getByText("Can't reach 127.0.0.1:4197")).toBeTruthy();
  expect(screen.getByText("Offline")).toBeTruthy();
});

it("shows the probe's status and error when the Gateway is degraded or unreachable", async () => {
  let reply: unknown = { reachable: true, status: "degraded", latencyMs: 80, checkedAt: "x" };
  const { ui } = makeUi(async (cmd) => (cmd === "gateway_probe" ? reply : { node: null, links: [] }));
  render(<GatewaySettings ui={ui} onSetGateway={vi.fn()} onDevices={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText("Gateway degraded")).toBeTruthy();
  expect(screen.getByText("80 ms")).toBeTruthy();
  reply = { reachable: false, status: null, latencyMs: null, checkedAt: "x", error: "Connection refused" };
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText("Gateway unreachable")).toBeTruthy();
  expect(screen.getByText("Connection refused")).toBeTruthy();
});
