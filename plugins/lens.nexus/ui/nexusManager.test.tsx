// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  NEUTRAL_NO_PROVIDER_MESSAGE,
  NexusManagerView,
} from "./components/NexusManagerView";
import { makeNexusUsageStrip } from "./components/NexusUsageStrip";
import {
  NEXUS_MANAGER_PREFS_STORAGE_KEY,
  countManagerAlerts,
  loadNexusManagerPreferences,
  saveNexusManagerPreferences,
  type AccountView,
  type AccountsListResponse,
  type PluginBackend,
} from "./nexusManagerApi";
import manifest from "../lens-plugin.json";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function makeMockAccounts(): AccountView[] {
  return [
    {
      id: "acc_01ALPHA",
      harness: "claude",
      label: "Work Claude",
      profileMode: "isolated",
      expectedHandle: "owner@example.com",
      status: "active",
      signinHint: null,
      configVersion: 3,
      configDrifted: false,
      authRevision: 2,
      lastVerifiedAt: "2026-12-14T12:00:00Z",
      attachedIdentities: [
        { agentId: "agt_01KERNEL", name: "kernel", presence: "online" },
      ],
      usage: {
        windows: [
          { label: "5-hour", weekly: false, percentLeft: 72, resetsAt: "2026-12-14T18:00:00Z" },
          { label: "Weekly", weekly: true, percentLeft: 8, resetsAt: "2026-12-20T00:00:00Z" },
        ],
        observedAt: "2026-12-14T12:00:00Z",
        stale: false,
      },
    },
    {
      id: "acc_01BETA",
      harness: "antigravity",
      label: "Personal Agy",
      profileMode: "host_default",
      expectedHandle: "agy@example.com",
      status: "pending_signin",
      signinHint: "Run vendor CLI sign-in on this machine.",
      configVersion: 1,
      configDrifted: true,
      authRevision: 1,
      lastVerifiedAt: null,
      attachedIdentities: [],
      usage: {
        windows: [],
        observedAt: null,
        stale: false,
      },
    },
  ];
}

function makeStubBackend(
  initial: AccountsListResponse,
): { backend: PluginBackend; calls: Array<{ cmd: string; payload: unknown }> } {
  let state: AccountsListResponse = {
    providerAvailable: initial.providerAvailable,
    accounts: initial.accounts.map((a) => ({ ...a })),
  };
  const calls: Array<{ cmd: string; payload: unknown }> = [];

  const backend: PluginBackend = {
    invoke: vi.fn(async (cmd: string, payload?: unknown) => {
      calls.push({ cmd, payload });
      const args = (payload ?? {}) as Record<string, unknown>;
      if (cmd === "accounts_list") {
        return {
          providerAvailable: state.providerAvailable,
          accounts: state.accounts.map((a) => ({ ...a })),
        };
      }
      if (cmd === "accounts_rename") {
        const id = String(args.id);
        const label = String(args.label);
        state.accounts = state.accounts.map((a) =>
          a.id === id ? { ...a, label } : a,
        );
        return state.accounts.find((a) => a.id === id);
      }
      if (cmd === "accounts_pause") {
        const id = String(args.id);
        state.accounts = state.accounts.map((a) =>
          a.id === id ? { ...a, status: "disabled", authRevision: a.authRevision + 1 } : a,
        );
        return state.accounts.find((a) => a.id === id);
      }
      if (cmd === "accounts_resume") {
        const id = String(args.id);
        state.accounts = state.accounts.map((a) =>
          a.id === id ? { ...a, status: "active", authRevision: a.authRevision + 1 } : a,
        );
        return state.accounts.find((a) => a.id === id);
      }
      if (cmd === "accounts_refresh_usage") {
        const id = String(args.id);
        return state.accounts.find((a) => a.id === id);
      }
      if (cmd === "identity_attach_account") {
        const agentId = String(args.agentId);
        const accountId = String(args.accountId);
        state.accounts = state.accounts.map((a) =>
          a.id === accountId
            ? {
                ...a,
                attachedIdentities: [
                  ...a.attachedIdentities,
                  { agentId, name: agentId, presence: "online" },
                ],
              }
            : a,
        );
        return { agentId, byHarness: { claude: accountId }, version: 2 };
      }
      if (cmd === "identity_detach_account") {
        const agentId = String(args.agentId);
        const harness = String(args.harness);
        state.accounts = state.accounts.map((a) =>
          a.harness === harness
            ? {
                ...a,
                attachedIdentities: a.attachedIdentities.filter((i) => i.agentId !== agentId),
              }
            : a,
        );
        return { agentId, byHarness: {}, version: 3 };
      }
      throw new Error(`unexpected command ${cmd}`);
    }) as PluginBackend["invoke"],
  };
  return { backend, calls };
}

describe("Nexus Manager (provider-agnostic Lens UI inside lens.nexus)", () => {
  it("declares nexus-usage-strip footer rail and open-manager command in lens.nexus manifest", () => {
    expect(manifest.contributes.rail).toContainEqual(
      expect.objectContaining({ id: "nexus-usage-strip", placement: "footer" }),
    );
    expect(manifest.contributes.commands).toContainEqual(
      expect.objectContaining({ id: "open-manager" }),
    );
  });

  it("shows a neutral, provider-agnostic empty state when no accounts plugin is installed", async () => {
    const { backend } = makeStubBackend({ providerAvailable: false, accounts: [] });
    render(<NexusManagerView backend={backend} />);

    const empty = await screen.findByTestId("nexus-manager-no-provider");
    expect(empty.textContent).toContain(NEUTRAL_NO_PROVIDER_MESSAGE);
    // Must never hardcode any third-party accounts plugin name!
    expect(empty.textContent?.toLowerCase()).not.toContain("nexus-accounts");
  });

  it("renders synthetic accounts provider data with regression rename, attach/detach, pause/resume, and zero login UI", async () => {
    const { backend, calls } = makeStubBackend({
      providerAvailable: true,
      accounts: makeMockAccounts(),
    });
    const { container } = render(
      <NexusManagerView
        backend={backend}
        availableIdentities={[
          { agentId: "agt_01KERNEL", name: "kernel", harness: "claude" },
          { agentId: "agt_01TRIAGE", name: "triage", harness: "antigravity" },
        ]}
      />,
    );

    await screen.findByText("Work Claude");
    expect(screen.getByText("Personal Agy")).toBeTruthy();
    expect(screen.getByText("Run vendor CLI sign-in on this machine.")).toBeTruthy();
    expect(screen.getByText("config drifted")).toBeTruthy();
    expect(screen.getByText(/kalman \(agt_01KALMAN\) · online/)).toBeTruthy();

    // Zero login / OAuth / API-key forms
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByText(/Log in again/i)).toBeNull();
    expect(screen.queryByText(/Add account/i)).toBeNull();

    // Alert badge counts critical (8% <= 10%) + pending_signin warning = 2
    expect(screen.getByTestId("nexus-manager-alert-count").textContent).toContain("2 alerts");

    // Pin acc_01ALPHA BEFORE T-1279 rename — pin must stay keyed by opaque account_ref!
    const pinButtons = screen.getAllByRole("button", { name: "Pin to strip" });
    fireEvent.click(pinButtons[1]!); // sorted: antigravity first, claude second
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toContain("acc_01ALPHA");

    // T-1279 display-only label rename preserves opaque account_ref & strip pin
    const renameButtons = screen.getAllByRole("button", { name: "Rename" });
    fireEvent.click(renameButtons[1]!);
    const input = screen.getByLabelText("Rename Work Claude");
    fireEvent.change(input, { target: { value: "Work Main" } });
    fireEvent.click(screen.getByRole("button", { name: "Save label" }));

    await screen.findByText("Work Main");
    expect(calls).toContainEqual({
      cmd: "accounts_rename",
      payload: { id: "acc_01ALPHA", label: "Work Main" },
    });
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toContain("acc_01ALPHA");

    // Detach existing identity from acc_01ALPHA
    fireEvent.click(screen.getByRole("button", { name: "Detach" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "identity_detach_account",
        payload: { agentId: "agt_01KERNEL", harness: "claude" },
      }),
    );

    // Attach agt_01TRIAGE to Personal Agy
    const select = screen.getByLabelText("Select identity for Personal Agy");
    fireEvent.change(select, { target: { value: "agt_01TRIAGE" } });
    const attachBtns = screen.getAllByRole("button", { name: "Attach" });
    fireEvent.click(attachBtns[0]!);
    await waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "identity_attach_account",
        payload: { agentId: "agt_01TRIAGE", accountId: "acc_01BETA", replace: true },
      }),
    );

    // Switch to Usage & Allowance tab
    fireEvent.click(screen.getByRole("button", { name: "Usage & Allowance" }));
    await screen.findByTestId("nexus-manager-usage-section");
    expect(screen.getByText("72% left")).toBeTruthy();
    expect(screen.getByText("8% left")).toBeTruthy();
  });

  it("resets legacy numeric slot prefs and preserves opaque account_ref pins across renames in NexusUsageStrip", async () => {
    // Seed legacy shape without pinnedAccountRefs -> resets cleanly to empty
    window.localStorage.setItem(
      NEXUS_MANAGER_PREFS_STORAGE_KEY,
      JSON.stringify({ pinned: [{ provider: "claude", slot: 1 }], warnThreshold: 30, alertThreshold: 12 }),
    );
    const migrated = loadNexusManagerPreferences();
    expect(migrated.pinnedAccountRefs).toEqual([]);
    expect(migrated.warnThreshold).toBe(30);
    expect(migrated.alertThreshold).toBe(12);

    // Save pin by opaque account_ref and verify NexusUsageStrip shows renamed label + quick-view
    saveNexusManagerPreferences({
      schemaVersion: 1,
      pinnedAccountRefs: ["acc_01ALPHA"],
      warnThreshold: 25,
      alertThreshold: 10,
      dismissedAlerts: [],
    });

    const accounts = makeMockAccounts();
    accounts[0]!.label = "Renamed Work Claude";
    const alerts = countManagerAlerts(accounts, loadNexusManagerPreferences());
    expect(alerts).toEqual({ total: 2, critical: 1, warnings: 1 });

    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    const openSurface = vi.fn();
    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface } },
    } as never);

    render(<Strip />);
    const strip = await screen.findByTestId("nexus-usage-strip");
    expect(strip.textContent).toContain("Renamed Work Claude");
    expect(strip.textContent).toContain("8%");

    fireEvent.click(screen.getByRole("button"));
    await screen.findByTestId("nexus-usage-quickview");
    fireEvent.click(screen.getByRole("button", { name: "Open Nexus Manager" }));
    expect(openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "manager", section: "usage" },
      { title: "Nexus Manager" },
    );
  });
});
