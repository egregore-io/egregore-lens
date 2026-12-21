import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";
import {
  clearTerminalProvidersForTest,
  setTerminalProviderActivationHint,
  connectTerminalEndpoint,
  registerTerminalProvider,
} from "./terminalProviderRegistry";

describe("terminalProviderRegistry", () => {
  afterEach(() => clearTerminalProvidersForTest());

  const endpoint: TerminalEndpointRef = {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: "agent:helper",
    writable: true,
  };

  it("connects through the registered provider", async () => {
    const connect = vi.fn(async () => ({
      onOutput: vi.fn(() => () => undefined),
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    await connectTerminalEndpoint(endpoint);

    expect(connect).toHaveBeenCalledWith(endpoint);
  });

  it("throws loudly for missing providers once the wait expires", async () => {
    vi.useFakeTimers();
    try {
      const pending = connectTerminalEndpoint(endpoint);
      const outcome = expect(pending).rejects.toThrow(
        /No terminal provider registered/,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a late-registering provider (boot-restore race)", async () => {
    // A persisted terminal pane can restore BEFORE its plugin activates and
    // registers the provider; the connect must recover, not fail one-shot.
    vi.useFakeTimers();
    try {
      const connect = vi.fn(async () => ({
        onOutput: vi.fn(() => () => undefined),
        write: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
      }));
      const pending = connectTerminalEndpoint(endpoint);
      await vi.advanceTimersByTimeAsync(1_000);
      registerTerminalProvider("lens.plugins.nexus.terminal", { connect });
      await pending;
      expect(connect).toHaveBeenCalledWith(endpoint);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the activation hint for a missing provider, then connects", async () => {
    // A bare restored terminal pane never activates its plugin; the hint is
    // how plugin infra gets woken so the provider can register.
    const connect = vi.fn(async () => ({
      onOutput: vi.fn(() => () => undefined),
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    }));
    const hint = vi.fn((providerId: string) => {
      registerTerminalProvider(providerId, { connect });
    });
    setTerminalProviderActivationHint(hint);

    await connectTerminalEndpoint(endpoint);

    expect(hint).toHaveBeenCalledWith("lens.plugins.nexus.terminal");
    expect(connect).toHaveBeenCalledWith(endpoint);
  });

  it("rejects duplicate providers", () => {
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect: vi.fn() });
    expect(() =>
      registerTerminalProvider("lens.plugins.nexus.terminal", { connect: vi.fn() }),
    ).toThrow(/already registered/);
  });

  it("rejects provider ids that are not plugin-owned", () => {
    expect(() =>
      registerTerminalProvider("nexus", { connect: vi.fn() }),
    ).toThrow(/must be plugin-owned/);
  });
});
