// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMeterLabel, makeNexusUsageStrip } from "./components/NexusUsageStrip";
import {
  NEXUS_MANAGER_PREFS_STORAGE_KEY,
  loadNexusManagerPreferences,
  saveNexusManagerPreferences,
  type AccountView,
  type PluginBackend,
} from "./nexusManagerApi";

function makeAccount(overrides: Partial<AccountView> & { id: string; harness: string; label: string }): AccountView {
  return {
    profileMode: "isolated",
    expectedHandle: null,
    status: "active",
    signinHint: null,
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    lastVerifiedAt: null,
    attachedIdentities: [],
    usage: {
      windows: [],
      observedAt: null,
      stale: false,
    },
    ...overrides,
  };
}

describe("NexusUsageStrip visible per-account meters", () => {
  beforeEach(() => {
    window.localStorage.removeItem(NEXUS_MANAGER_PREFS_STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("derives account labels from handles, auto-labels, and custom labels", () => {
    expect(
      accountMeterLabel({
        harness: "claude",
        label: "claude (supervisor.work@example.com)",
        expectedHandle: "supervisor.work@example.com",
      }),
    ).toBe("supervisor.work@example.com");

    expect(
      accountMeterLabel({
        harness: "antigravity",
        label: "antigravity (supervisor.personal@example.com)",
        expectedHandle: "supervisor.personal@example.com",
      }),
    ).toBe("supervisor.personal@example.com");

    expect(
      accountMeterLabel({
        harness: "codex",
        label: "codex default",
        expectedHandle: null,
      }),
    ).toBe("default");

    expect(
      accountMeterLabel({
        harness: "codex",
        label: "codex default",
        expectedHandle: "supervisor@openai.com",
      }),
    ).toBe("supervisor@openai.com");

    expect(
      accountMeterLabel(
        {
          harness: "claude",
          label: "Team",
          expectedHandle: "work@example.com",
        },
        true,
      ),
    ).toBe("Team · work@example.com");
  });

  it("renders two unlabeled rail meters for two accounts on one provider, pins by account_ref, and groups them under one provider in quick view", async () => {
    const resetA = new Date(Date.now() + 3 * 3600_000).toISOString();
    const resetB = new Date(Date.now() + 72 * 3600_000).toISOString();

    const claudeWork = makeAccount({
      id: "acc_01CLAUDE_WORK",
      harness: "claude",
      label: "claude (supervisor@work.com)",
      expectedHandle: "supervisor@work.com",
      usage: {
        windows: [
          { label: "Weekly", weekly: true, percentLeft: 91, resetsAt: resetB },
          { label: "5-hour", weekly: false, percentLeft: 74, resetsAt: resetA },
        ],
        observedAt: new Date().toISOString(),
        stale: false,
      },
    });
    const claudePersonal = makeAccount({
      id: "acc_01CLAUDE_PERSONAL",
      harness: "claude",
      label: "claude (supervisor@personal.com)",
      expectedHandle: "supervisor@personal.com",
      usage: {
        windows: [{ label: "Weekly", weekly: true, percentLeft: 18, resetsAt: resetB }],
        observedAt: new Date().toISOString(),
        stale: false,
      },
    });
    const codexDefault = makeAccount({
      id: "acc_01CODEX_DEFAULT",
      harness: "codex",
      label: "codex default",
      usage: {
        windows: [{ label: "Weekly", weekly: true, percentLeft: 55, resetsAt: resetB }],
        observedAt: new Date().toISOString(),
        stale: false,
      },
    });

    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [claudeWork, claudePersonal, codexDefault] };
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
    } as never);

    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const meters = () => [...trigger.querySelectorAll(".lens-rl-meter")];
    // No account text or number on the strip (Operator): accounts are told apart by order and pins.
    const identifiers = () => meters().map((el) => el.querySelector(".lens-rl-meter-mark small")?.textContent ?? null);
    const verifyCompact = () => {
      for (const meter of meters()) {
        expect(meter.querySelector(".lens-rl-meter-mark")).toBeTruthy();
        expect(meter.querySelector(".lens-rl-meter-label")).toBeNull();
        expect(meter.textContent).not.toMatch(/@|default/);
      }
    };

    expect(meters().map((el) => el.getAttribute("data-account-ref"))).toEqual([
      "acc_01CLAUDE_WORK",
      "acc_01CLAUDE_PERSONAL",
      "acc_01CODEX_DEFAULT",
    ]);
    verifyCompact();
    expect(identifiers()).toEqual([null, null, null]);
    // The full email stays in the tooltip/accessible name.
    expect(meters()[0]!.getAttribute("aria-label")).toContain("supervisor@work.com");
    expect(meters()[1]!.getAttribute("aria-label")).toContain("supervisor@personal.com");
    expect([...meters()[0]!.querySelectorAll(".usage-allowance-layer")].map(el => el.getAttribute("data-window")))
      .toEqual(["week", "five-hours"]);
    expect(meters()[1]!.getAttribute("data-tone")).toBe("warn");

    // Open quick view: one Claude Code section listing BOTH accounts, plus Codex section.
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    const claudeList = within(dialog).getByRole("list", { name: "Claude Code" });
    const claudeItems = within(claudeList).getAllByRole("listitem");
    expect(claudeItems).toHaveLength(2);
    expect(claudeItems[0]!.textContent).toContain("supervisor@work.com");
    expect(claudeItems[0]!.textContent).toContain("91% left");
    expect(claudeItems[1]!.textContent).toContain("supervisor@personal.com");
    expect(claudeItems[1]!.textContent).toContain("18% left");

    // Edit strip: reorder and remove individual account_refs.
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit strip" }));
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Move Claude Code 1 · claude (supervisor@personal.com) earlier",
      }),
    );
    expect(meters().map((el) => el.getAttribute("data-account-ref"))).toEqual([
      "acc_01CLAUDE_PERSONAL",
      "acc_01CLAUDE_WORK",
      "acc_01CODEX_DEFAULT",
    ]);
    verifyCompact();
    // Still no number after reordering: order and pins tell accounts apart.
    expect(identifiers()).toEqual([null, null, null]);
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual([
      "acc_01CLAUDE_PERSONAL",
      "acc_01CLAUDE_WORK",
      "acc_01CODEX_DEFAULT",
    ]);
  });

  it("disambiguates duplicate custom labels on one provider using expectedHandle and groups canonical provider aliases in quick view", async () => {
    const agyOne = makeAccount({
      id: "acc_01AGY_A",
      harness: "agy",
      label: "Team",
      expectedHandle: "alpha@example.com",
      usage: {
        windows: [{ label: "5-hour", weekly: false, percentLeft: 80, resetsAt: null }],
        observedAt: new Date().toISOString(),
        stale: false,
      },
    });
    const agyTwo = makeAccount({
      id: "acc_01AGY_B",
      harness: "antigravity",
      label: "Team",
      expectedHandle: "beta@example.com",
      usage: {
        windows: [{ label: "5-hour", weekly: false, percentLeft: 40, resetsAt: null }],
        observedAt: new Date().toISOString(),
        stale: false,
      },
    });

    // Pin both plus one missing/unavailable account ref.
    saveNexusManagerPreferences({
      schemaVersion: 1,
      pinnedAccountRefs: ["acc_01AGY_A", "acc_01AGY_B", "acc_01MISSING"],
      stripCustomized: true,
      warnThreshold: 25,
      alertThreshold: 10,
      dismissedAlerts: [],
    });

    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [agyOne, agyTwo] };
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
    } as never);

    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const meters = [...trigger.querySelectorAll(".lens-rl-meter")];
    // agy and antigravity are one provider; the strip still shows no label or number.
    expect(meters.map(el => el.textContent)).toEqual(["", "", ""]);
    expect(meters[0]!.getAttribute("aria-label")).toContain("alpha@example.com");
    expect(meters[1]!.getAttribute("aria-label")).toContain("beta@example.com");
    expect(meters[2]!.getAttribute("aria-label")).toContain("unavailable");

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    const sections = dialog.querySelectorAll(".lens-usage-quick-section");
    expect(sections).toHaveLength(1);
    const agyList = within(dialog).getByRole("list", { name: "Antigravity" });
    expect(within(agyList).getAllByRole("listitem")).toHaveLength(2);
    expect(agyList.textContent).toContain("alpha@example.com");
    expect(agyList.textContent).toContain("beta@example.com");
  });

  it("shows no identifier on the strip even when a provider repeats (no account label of any kind)", async () => {
    const usage = {
      windows: [{ label: "Weekly", weekly: true, percentLeft: 60, resetsAt: null }],
      observedAt: new Date().toISOString(),
      stale: false,
    };
    const claudeA = makeAccount({ id: "acc_01CLAUDE_A", harness: "claude", label: "claude (a@example.com)", expectedHandle: "a@example.com", usage });
    const claudeB = makeAccount({ id: "acc_01CLAUDE_B", harness: "claude", label: "claude (b@example.com)", expectedHandle: "b@example.com", usage });
    const codex = makeAccount({ id: "acc_01CODEX", harness: "codex", label: "codex default", usage });
    saveNexusManagerPreferences({
      schemaVersion: 1,
      pinnedAccountRefs: ["acc_01CLAUDE_A", "acc_01CLAUDE_B", "acc_01CODEX"],
      stripCustomized: true,
      warnThreshold: 25,
      alertThreshold: 10,
      dismissedAlerts: [],
    });
    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "accounts_list") return { providerAvailable: true, accounts: [claudeA, claudeB, codex] };
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };
    const Strip = makeNexusUsageStrip({ ctx: { backend, nav: { openSurface: vi.fn() } } } as never);

    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const meters = [...trigger.querySelectorAll(".lens-rl-meter")];
    expect(meters.map((el) => el.getAttribute("data-account-ref"))).toEqual(["acc_01CLAUDE_A", "acc_01CLAUDE_B", "acc_01CODEX"]);
    expect(meters.map((el) => el.textContent)).toEqual(["", "", ""]);
    expect(trigger.querySelector(".lens-rl-meter-mark small")).toBeNull();
    // The account stays identifiable on hover.
    expect(meters[0]!.getAttribute("aria-label")).toContain("a@example.com");
    expect(meters[1]!.getAttribute("aria-label")).toContain("b@example.com");
  });
});
