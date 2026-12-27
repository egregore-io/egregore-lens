// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileConnectionDetail } from "@/runtime/mobile";

describe("the phone says plainly whether it is connected", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 42, 5));
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("names the three states", async () => {
    vi.doMock("./phoneViewport", () => ({ installPhoneViewport: vi.fn() }));
    const { connectionText } = await import("./mobileEntry");
    const now = Date.now();
    const base = { offline: false, refused: false };
    expect(connectionText({ ...base, status: "connected" })).toBe("Connected");
    expect(connectionText({ ...base, status: "reconnecting", disconnectedAt: now, nextRetryAt: now + 4000 }, now))
      .toBe("Reconnecting (next try in 4s)");
    expect(connectionText({ ...base, status: "reconnecting", disconnectedAt: now, nextRetryAt: now + 1 }, now))
      .toBe("Reconnecting (next try in 1s)");
    expect(connectionText({ ...base, status: "reconnecting", disconnectedAt: now }, now)).toBe("Reconnecting (trying now)");
    const clock = new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(connectionText({ ...base, status: "disconnected", refused: true, disconnectedAt: now }, now))
      .toBe(`Disconnected since ${clock}`);
    // No network: Disconnected, even while the transport keeps its retry schedule.
    expect(connectionText({ ...base, status: "reconnecting", offline: true, disconnectedAt: now, nextRetryAt: now + 8000 }, now))
      .toBe(`Disconnected since ${clock}`);
  });

  it("says in plain words that something loads slowly, or that the line was cut", async () => {
    vi.doMock("./phoneViewport", () => ({ installPhoneViewport: vi.fn() }));
    const { slowLoadingText } = await import("./mobileEntry");
    const base = { offline: false, refused: false };
    expect(slowLoadingText({ ...base, status: "connected" })).toBe("The connection is slow. Lens is still loading.");
    expect(slowLoadingText({ ...base, status: "connecting" })).toBe("The connection is slow. Lens is still loading.");
    expect(slowLoadingText({ ...base, status: "reconnecting" })).toBe("The line was cut. Lens is trying again.");
  });

  it("counts down to the next try, then says Connected and gets out of the way", async () => {
    let detail: MobileConnectionDetail = { status: "connecting", offline: false, refused: false };
    const listeners = new Set<() => void>();
    const set = (next: MobileConnectionDetail) => {
      detail = next;
      for (const listener of listeners) listener();
    };
    vi.doMock("@/runtime/mobile", () => ({
      getMobileConnectionDetail: () => detail,
      hasInterruptedSend: () => false,
      installMobileTransport: () => Promise.resolve(),
      isMobileAuthRequired: () => false,
      retryMobileConnection: vi.fn(),
      subscribeMobileConnection: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }));
    vi.doMock("./phoneViewport", () => ({ installPhoneViewport: vi.fn() }));
    const { connectWorkbench } = await import("./mobileEntry");
    await connectWorkbench();
    const bar = document.querySelector<HTMLElement>("aside.lens-connection")!;
    const message = bar.querySelector("span")!;

    set({ status: "connected", offline: false, refused: false });
    // The first connect is quiet.
    expect(bar.hidden).toBe(true);

    const droppedAt = Date.now();
    set({ status: "reconnecting", disconnectedAt: droppedAt, nextRetryAt: droppedAt + 8000, offline: false, refused: false });
    expect(bar.hidden).toBe(false);
    expect(message.textContent).toBe("Reconnecting (next try in 8s)");
    vi.advanceTimersByTime(3000);
    expect(message.textContent).toBe("Reconnecting (next try in 5s)");
    vi.advanceTimersByTime(4000);
    expect(message.textContent).toBe("Reconnecting (next try in 1s)");

    set({ status: "reconnecting", disconnectedAt: droppedAt, offline: true, refused: false });
    expect(bar.dataset.offline).toBe("true");
    expect(message.textContent).toMatch(/^Disconnected since \d/);

    set({ status: "connected", offline: false, refused: false });
    expect(bar.hidden).toBe(false);
    expect(bar.dataset.state).toBe("connected");
    expect(message.textContent).toBe("Connected");
    vi.advanceTimersByTime(2999);
    expect(bar.hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(bar.hidden).toBe(true);

    set({ status: "disconnected", disconnectedAt: Date.now(), offline: false, refused: true });
    expect(bar.hidden).toBe(false);
    expect(message.textContent).toMatch(/^Disconnected since \d/);
    const retry = [...bar.querySelectorAll("button")].find(button => button.textContent === "Retry")!;
    expect(retry.hidden).toBe(false);
  });
});
