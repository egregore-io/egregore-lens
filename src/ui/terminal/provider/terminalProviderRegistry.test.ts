import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";
import {
  clearTerminalProvidersForTest,
  connectTerminalEndpoint,
  registerTerminalProvider,
} from "./terminalProviderRegistry";

describe("terminalProviderRegistry", () => {
  afterEach(() => clearTerminalProvidersForTest());

  const endpoint: TerminalEndpointRef = {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: "agent:harbor",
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

  it("throws loudly for missing providers", async () => {
    await expect(connectTerminalEndpoint(endpoint)).rejects.toThrow(
      /No terminal provider registered/,
    );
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
