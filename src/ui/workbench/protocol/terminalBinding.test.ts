import { describe, expect, it } from "vitest";
import {
  isTerminalPaneBinding,
  terminalEndpointRefEquals,
  type TerminalPaneBinding,
} from "./terminalBinding";

describe("terminalBinding", () => {
  const binding: TerminalPaneBinding = {
    endpoint: {
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:helper:runtime:rt-1",
      title: "helper",
      writable: true,
      resizePty: false,
    },
  };

  it("accepts a durable opaque endpoint ref", () => {
    expect(isTerminalPaneBinding(binding)).toBe(true);
  });

  it("rejects non-durable metadata anywhere in the binding", () => {
    expect(
      isTerminalPaneBinding({
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:helper",
          metadata: { live: () => true },
        },
      }),
    ).toBe(false);
  });

  it("requires namespace-shaped provider ids but never enumerates plugin ids", () => {
    expect(
      isTerminalPaneBinding({
        endpoint: { providerId: "nexus", endpointId: "x" },
      }),
    ).toBe(false);
    expect(
      isTerminalPaneBinding({
        endpoint: { providerId: "lens.plugins.anything.terminal", endpointId: "x" },
      }),
    ).toBe(true);
  });

  it("compares endpoint refs by provider id and endpoint id only", () => {
    expect(
      terminalEndpointRefEquals(
        { providerId: "lens.plugins.nexus.terminal", endpointId: "a", title: "A" },
        { providerId: "lens.plugins.nexus.terminal", endpointId: "a", title: "B" },
      ),
    ).toBe(true);
    expect(
      terminalEndpointRefEquals(
        { providerId: "lens.plugins.nexus.terminal", endpointId: "a" },
        { providerId: "lens.plugins.nexus.terminal", endpointId: "b" },
      ),
    ).toBe(false);
  });

  it("requires resizePty to be a boolean when present", () => {
    expect(
      isTerminalPaneBinding({
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:helper",
          resizePty: false,
        },
      }),
    ).toBe(true);
    expect(
      isTerminalPaneBinding({
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:helper",
          resizePty: "yes",
        },
      }),
    ).toBe(false);
  });
});
