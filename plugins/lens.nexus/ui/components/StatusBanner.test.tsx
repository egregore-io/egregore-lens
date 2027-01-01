// @vitest-environment jsdom
// Manual gateway affordance (operator request): the banner must carry a real
// input a user can type into — auto-detect stays default, probe failures
// surface typed errors, and a connected gateway renders no banner at all.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as mobile from "@/runtime/mobile";
import { StatusBanner } from "./StatusBanner";

const snap = (status: unknown) => ({ status } as never);

describe("StatusBanner gateway affordance", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("lets a connected phone retry an absent Gateway without changing desktop settings", () => {
    vi.spyOn(mobile, "hasMobileBridge").mockReturnValue(true);
    vi.spyOn(mobile, "getMobileConnectionStatus").mockReturnValue("connected");
    const retry = vi.fn();
    render(<StatusBanner snapshot={snap({ configured: false, connected: false })} onRetry={retry} onSetGateway={vi.fn()} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("renders nothing when connected", () => {
    render(<StatusBanner snapshot={snap({ configured: true, connected: true })} onRetry={() => {}} onSetGateway={async () => {}} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("gateway-push-unsupported-banner")).toBeNull();
  });

  it("shows visible 'Gateway too old for live updates' notice when connected Gateway lacks push events", () => {
    const snapshot = {
      gatewayPushUnsupported: true,
      gatewayOffline: false,
      status: { configured: true, connected: true, gatewayUrl: "http://g" },
    } as never;
    render(<StatusBanner snapshot={snapshot} onRetry={() => {}} onSetGateway={vi.fn()} />);
    expect(screen.getByTestId("gateway-push-unsupported-banner").textContent).toContain(
      "Gateway too old for live updates",
    );
  });

  it("shows a compact retry for a previously verified Gateway outage", () => {
    const retry = vi.fn();
    const snapshot = { gatewayOffline: true, status: { configured: true, connected: false, gatewayUrl: "http://g" } } as never;
    render(<StatusBanner snapshot={snapshot} onRetry={retry} onSetGateway={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("Gateway offline");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Gateway URL")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("unconfigured state shows the gateway input and submits the typed URL", async () => {
    const onSetGateway = vi.fn().mockResolvedValue(undefined);
    render(<StatusBanner snapshot={snap({ configured: false, connected: false })} onRetry={() => {}} onSetGateway={onSetGateway} />);
    expect(screen.getByRole("alert").textContent).toMatch(/not configured/);
    const input = screen.getByLabelText("Gateway URL") as HTMLInputElement;
    fireEvent.change(input, { target: { value: " http://10.0.0.7:4100 " } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onSetGateway).toHaveBeenCalledWith("http://10.0.0.7:4100"));
    expect(input.value).toBe(""); // cleared on success
  });

  it("Auto-detect clears the manual URL (null)", async () => {
    const onSetGateway = vi.fn().mockResolvedValue(undefined);
    render(<StatusBanner snapshot={snap({ configured: true, connected: false, gatewayUrl: "http://manual:1", error: "down" })} onRetry={() => {}} onSetGateway={onSetGateway} />);
    fireEvent.click(screen.getByRole("button", { name: "Auto-detect" }));
    await waitFor(() => expect(onSetGateway).toHaveBeenCalledWith(null));
  });

  it("a failed probe surfaces the typed error and keeps the affordance usable", async () => {
    const onSetGateway = vi.fn().mockRejectedValue(new Error("gateway at http://dead:1 failed the health probe — URL not saved"));
    render(<StatusBanner snapshot={snap({ configured: false, connected: false })} onRetry={() => {}} onSetGateway={onSetGateway} />);
    fireEvent.change(screen.getByLabelText("Gateway URL"), { target: { value: "http://dead:1" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/not saved/));
    expect((screen.getByLabelText("Gateway URL") as HTMLInputElement).disabled).toBe(false);
  });

  it("without the callback the banner still renders retry-only (no dead controls)", () => {
    render(<StatusBanner snapshot={snap({ configured: false, connected: false })} onRetry={() => {}} />);
    expect(screen.queryByLabelText("Gateway URL")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry connection" })).toBeTruthy();
  });
});

describe("GatewayForm standalone (connected-state control)", () => {
  afterEach(cleanup);
  it("submits and clears independently of any banner", async () => {
    const { GatewayForm } = await import("./StatusBanner");
    const onSetGateway = vi.fn().mockResolvedValue(undefined);
    render(<GatewayForm onSetGateway={onSetGateway} />);
    fireEvent.change(screen.getByLabelText("Gateway URL"), { target: { value: "http://127.0.0.1:4551" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onSetGateway).toHaveBeenCalledWith("http://127.0.0.1:4551"));
  });
});
