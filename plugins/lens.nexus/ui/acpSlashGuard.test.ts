import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import {
  guardAcpComposerText,
  NexusUi,
  type NexusCommandCatalog,
} from "./runtime";

const ACP_CATALOG: NexusCommandCatalog = {
  harness: "codex",
  catalogVersion: "v1",
  commands: [
    {
      name: "compact",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [],
    },
    {
      name: "review",
      class: "harness",
      invocation: "input-passthrough",
      needsTurn: true,
      args: [],
    },
    {
      name: "model",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [{ name: "model", type: "string", required: true }],
    },
  ],
};

function makeAcpUi(transport: "acp" | "pty" = "acp") {
  const member = {
    name: "Drafter",
    agentId: "a_drafter",
    sessionId: "s_drafter",
    runtimeId: "s_drafter",
    harness: "codex",
    presence: "online",
    active: true,
    kind: "agent",
    role: "worker",
    capabilities: [],
  };
  const runtime = {
    runtimeId: "s_drafter",
    agentId: "a_drafter",
    sessionId: "s_drafter",
    name: "Drafter",
    harness: "codex",
    transport,
    presence: "online",
    active: true,
  };
  const invoke = vi.fn(async (cmd: string) => {
    if (cmd === "commands") return ACP_CATALOG;
    if (cmd === "prompt") return { status: "accepted", clientMessageId: "cm-1" };
    if (cmd === "steer") return { outcome: "injected" };
    if (cmd === "command") return { status: "ok" };
    if (cmd === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        recordingMode: "gateway",
        identity: { name: "Supervisor", kind: "human" },
      };
    }
    if (cmd === "members") return { members: [member] };
    if (cmd === "runtimes") return { runtimes: [runtime] };
    if (cmd === "threads") return { threads: [] };
    if (cmd === "inbox") return { items: [] };
    return {};
  });

  const kv = new Map<string, unknown>();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: {
      on: vi.fn(() => () => {}),
    },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  return { ui, invoke };
}

describe("headless ACP composer slash guard", () => {
  it("refuses bare '/' and '/ ' on ACP sessions", () => {
    for (const bare of ["/", "/ ", "  /\t\n "]) {
      const res = guardAcpComposerText(bare, {
        transport: "acp",
        catalog: ACP_CATALOG,
      });
      expect(res.kind).toBe("reject");
      if (res.kind === "reject") {
        expect(res.message).toMatch(/bare "\/"/i);
      }
      // Also refused even before the catalog loads.
      expect(
        guardAcpComposerText(bare, { transport: "acp", catalog: null }).kind,
      ).toBe("reject");
    }
  });

  it("escapes unadvertised slash words and leading paths on ACP sessions", () => {
    expect(
      guardAcpComposerText("/unknownword", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "escaped", text: "\\/unknownword" });

    expect(
      guardAcpComposerText("/ hello", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "escaped", text: "\\/ hello" });

    expect(
      guardAcpComposerText("/home/supervisorlogin/foo.rs please check", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({
      kind: "escaped",
      text: "\\/home/supervisorlogin/foo.rs please check",
    });

    // Idempotent: already-escaped text is not double-escaped.
    expect(
      guardAcpComposerText("\\/unknownword", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "allow", text: "\\/unknownword" });
  });

  it("keeps known advertised commands and normal path text intact", () => {
    expect(
      guardAcpComposerText("/compact", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "allow", text: "/compact" });

    expect(
      guardAcpComposerText("/review main", {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "allow", text: "/review main" });

    const normal = "Please inspect /home/supervisorlogin/foo.rs and /etc/hosts";
    expect(
      guardAcpComposerText(normal, {
        transport: "acp",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "allow", text: normal });
  });

  it("leaves headed PTY sessions untouched", () => {
    expect(
      guardAcpComposerText("/", { transport: "pty", catalog: ACP_CATALOG }),
    ).toEqual({ kind: "allow", text: "/" });
    expect(
      guardAcpComposerText("/unknownword", {
        transport: "pty",
        catalog: ACP_CATALOG,
      }),
    ).toEqual({ kind: "allow", text: "/unknownword" });
  });

  it("wires guard into NexusUi.send and NexusUi.steerSession for ACP sessions", async () => {
    const { ui, invoke } = makeAcpUi("acp");
    const authority = { agentId: "a_drafter", sessionId: "s_drafter" };

    await ui.store.refresh();

    // Populate command catalog for the ACP session.
    ui.ensureCommandCatalog("Drafter", authority);
    await vi.waitFor(() => {
      expect(ui.commandCatalogFor("Drafter", authority)).not.toBeNull();
    });
    invoke.mockClear();

    // 1. Bare "/" and "/ " throw before invoking backend or creating outgoing rows.
    await expect(
      ui.send("session", "Drafter", "/", { sessionAuthority: authority }),
    ).rejects.toThrow(/bare "\/"/i);
    await expect(
      ui.send("session", "Drafter", "/ ", { sessionAuthority: authority }),
    ).rejects.toThrow(/bare "\/"/i);
    await expect(
      ui.steerSession("Drafter", "/", "cm-steer-bare", authority),
    ).rejects.toThrow(/bare "\/"/i);
    expect(invoke).not.toHaveBeenCalled();

    // 2. Unadvertised "/unknownword" is sent escaped as "\/unknownword".
    await ui.send("session", "Drafter", "/unknownword", {
      sessionAuthority: authority,
      clientMessageId: "cm-unknown",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "prompt",
      expect.objectContaining({ message: "\\/unknownword" }),
    );

    // 3. Known structured command "/compact" routes as command envelope.
    await ui.send("session", "Drafter", "/compact", {
      sessionAuthority: authority,
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "command",
      expect.objectContaining({ command: "compact" }),
    );

    // 4. Known passthrough command "/review" passes verbatim as prompt.
    await ui.send("session", "Drafter", "/review main", {
      sessionAuthority: authority,
      clientMessageId: "cm-review",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "prompt",
      expect.objectContaining({ message: "/review main" }),
    );

    // 5. Normal text with Unix paths passes verbatim.
    const normal = "Check /home/supervisorlogin/foo.rs and /etc/hosts";
    await ui.send("session", "Drafter", normal, {
      sessionAuthority: authority,
      clientMessageId: "cm-paths",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "prompt",
      expect.objectContaining({ message: normal }),
    );
  });
});
