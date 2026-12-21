// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { makeNexusUsageStrip } from "./components/NexusUsageStrip";
import type { AccountView, PluginBackend } from "./nexusManagerApi";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function makeAccount(
  overrides: Partial<AccountView> & Pick<AccountView, "id" | "harness" | "label">,
): AccountView {
  return {
    profileMode: "host_default",
    expectedHandle: null,
    status: "active",
    signinHint: null,
    configVersion: 0,
    configDrifted: false,
    authRevision: 1,
    lastVerifiedAt: null,
    attachedIdentities: [],
    usage: { windows: [], observedAt: null, stale: false },
    ...overrides,
  };
}

describe("NexusUsageStrip Antigravity + Codex auto-probe", () => {
  it("probes both stale/empty Antigravity and unprobed Codex accounts once within cooldown, without probing Claude", async () => {
    const agy = makeAccount({
      id: "acc_01AGY_STALE_EMPTY",
      harness: "antigravity",
      label: "antigravity (supervisor@example.com)",
      usage: {
        windows: [],
        observedAt: "2026-12-15T17:28:28Z",
        stale: true,
      },
    });
    const codex = makeAccount({
      id: "acc_01CODEX_EMPTY",
      harness: "codex",
      label: "codex default",
      usage: { windows: [], observedAt: null, stale: false },
    });
    const claudeEmpty = makeAccount({
      id: "acc_01CLAUDE_EMPTY",
      harness: "claude",
      label: "claude default",
      usage: { windows: [], observedAt: null, stale: false },
    });

    const refreshCalls: string[] = [];
    const futureWeek = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const futureFiveHour = new Date(Date.now() + 4 * 3_600_000).toISOString();

    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string, payload?: unknown) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [agy, codex, claudeEmpty] };
        }
        if (cmd === "accounts_refresh_usage") {
          const id = String((payload as { id: string }).id);
          refreshCalls.push(id);
          if (id === agy.id) {
            return {
              ...agy,
              usage: {
                windows: [
                  { label: "Gemini Models · Weekly", weekly: true, percentLeft: 60.5, resetsAt: futureWeek },
                  { label: "Gemini Models · 5h", weekly: false, percentLeft: 96.7, resetsAt: futureFiveHour },
                  { label: "Claude and GPT models · Weekly", weekly: true, percentLeft: 14.6, resetsAt: futureWeek },
                  { label: "Claude and GPT models · 5h", weekly: false, percentLeft: 100, resetsAt: null },
                ],
                observedAt: new Date().toISOString(),
                stale: false,
              },
            };
          }
          if (id === codex.id) {
            return {
              ...codex,
              usage: {
                windows: [{ label: "Weekly", weekly: true, percentLeft: 0, resetsAt: futureWeek }],
                observedAt: new Date().toISOString(),
                stale: false,
              },
            };
          }
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
    } as never);

    const first = render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });

    await vi.waitFor(() => {
      const agyEl = trigger.querySelector(`[data-account-ref='${agy.id}']`);
      const codexEl = trigger.querySelector(`[data-account-ref='${codex.id}']`);
      expect(agyEl?.getAttribute("data-unavailable")).toBe("false");
      expect(codexEl?.getAttribute("data-unavailable")).toBe("false");
      expect(agyEl?.getAttribute("aria-label")).toContain("Gemini Models · Weekly");
      expect(agyEl?.getAttribute("aria-label")).toContain("Claude and GPT models · Weekly");
      expect(codexEl?.getAttribute("aria-label")).toContain("0% left");
    });

    expect(refreshCalls).toEqual([agy.id, codex.id]);

    // Remounting within the 5-minute cooldown must not re-invoke refreshUsage.
    first.unmount();
    render(<Strip />);
    await screen.findByTestId("nexus-usage-strip");
    expect(refreshCalls).toEqual([agy.id, codex.id]);
  });

  it("re-probes stale Antigravity accounts with prior windows and ignores empty refresh responses", async () => {
    const futureWeek = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const agyStale = makeAccount({
      id: "acc_01AGY_STALE_KEEP",
      harness: "antigravity",
      label: "Antigravity Stale",
      usage: {
        windows: [{ label: "Gemini Models · Weekly", weekly: true, percentLeft: 61, resetsAt: futureWeek }],
        observedAt: "2026-12-15T17:28:28Z",
        stale: true,
      },
    });

    const refreshCalls: string[] = [];
    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string, payload?: unknown) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [agyStale] };
        }
        if (cmd === "accounts_refresh_usage") {
          refreshCalls.push(String((payload as { id: string }).id));
          return {
            ...agyStale,
            usage: { windows: [], observedAt: new Date().toISOString(), stale: false },
          };
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
    } as never);

    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });

    await vi.waitFor(() => {
      expect(refreshCalls).toEqual([agyStale.id]);
    });

    // Existing last-known window must be preserved when refreshUsage returns empty windows.
    const agyEl = trigger.querySelector(`[data-account-ref='${agyStale.id}']`);
    expect(agyEl?.getAttribute("data-unavailable")).toBe("false");
    expect(agyEl?.getAttribute("aria-label")).toContain("Last known 61% left");
  });
});
