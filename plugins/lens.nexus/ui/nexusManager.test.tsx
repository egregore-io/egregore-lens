// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NexusManagerView } from "./components/NexusManagerView";
import { accountReadings } from "./components/NexusUsageReadings";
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
      expectedHandle: "principal@example.com",
      status: "active",
      signinHint: null,
      configVersion: 3,
      configDrifted: false,
      authRevision: 2,
      lastVerifiedAt: "2026-12-14T12:00:00Z",
      attachedIdentities: [
        { agentId: "agt_01ESTIMATOR", name: "estimator", presence: "online" },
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

  it.each([true, false])("keeps OpenCode keys under Accounts, with or without an accounts provider (%s)", async (providerAvailable) => {
    const { backend } = makeStubBackend({ accounts: makeMockAccounts(), providerAvailable });
    const accounts = backend.invoke;
    let listing: unknown = { sourceGeneration: "one", installed: true,
      providers: [{ providerId: "openai", credentials: [{ id: "cred_1", kind: "api_key" }] }] };
    backend.invoke = (async (verb: string, args?: Record<string, unknown>) =>
      verb === "opencode_keys" ? listing : accounts(verb, args)) as PluginBackend["invoke"];
    const install = vi.fn();
    const view = render(<NexusManagerView backend={backend} onInstallOpenCode={install} />);
    expect(await screen.findByRole("group", { name: "OpenAI key" })).toBeTruthy();
    fireEvent.click(screen.getByText("Allowance"));
    expect(screen.queryByRole("group", { name: "OpenAI key" })).toBeNull();
    view.unmount();

    // Nexus takes keys, but OpenCode is not on its computer.
    listing = { sourceGeneration: "one", installed: false, providers: [] };
    const missing = render(<NexusManagerView backend={backend} onInstallOpenCode={install} />);
    fireEvent.click(await screen.findByRole("button", { name: "Install OpenCode" }));
    expect(install).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Paste the key")).toBeNull();
    missing.unmount();

    // An older Nexus takes none, and nothing speaks of them.
    listing = null;
    render(<NexusManagerView backend={backend} onInstallOpenCode={install} />);
    await screen.findAllByText(providerAvailable ? "Work Claude" : "Accounts unavailable");
    expect(screen.queryByText("OpenCode")).toBeNull();
  });

  it("reads the OpenCode keys again when the connection to Nexus changes", async () => {
    const { backend } = makeStubBackend({ accounts: makeMockAccounts(), providerAvailable: true });
    const accounts = backend.invoke;
    const list = (providerId: string) => ({ sourceGeneration: providerId, installed: true,
      providers: [{ providerId, credentials: [{ id: "cred_1", kind: "api_key" }] }] });
    let listing: unknown = list("openai");
    backend.invoke = (async (verb: string, args?: Record<string, unknown>) =>
      verb === "opencode_keys" ? listing : accounts(verb, args)) as PluginBackend["invoke"];
    const view = render(<NexusManagerView backend={backend} source="one" />);
    await screen.findByRole("group", { name: "OpenAI key" });
    listing = new Promise(() => {});
    view.rerender(<NexusManagerView backend={backend} source="two" />);
    // Nothing of the first connection stays while the second one is asked.
    expect(screen.queryByRole("group", { name: "OpenAI key" })).toBeNull();
    listing = list("google");
    view.rerender(<NexusManagerView backend={backend} source="three" />);
    await screen.findByRole("group", { name: "Google key" });
  });

  it("shows Accounts unavailable with Gateway and Try again when no accounts plugin is installed", async () => {
    const { backend, calls } = makeStubBackend({ providerAvailable: false, accounts: [] });
    const onOpenSettings = vi.fn();
    render(<NexusManagerView backend={backend} onOpenSettings={onOpenSettings} />);

    const empty = await screen.findByTestId("nexus-manager-no-provider");
    expect(screen.getByRole("heading", { level: 1, name: "Accounts unavailable" })).toBeTruthy();
    expect(screen.getByText("No accounts provider is connected.")).toBeTruthy();
    expect(empty.textContent).toContain("Connect a provider first");
    // Must never hardcode any third-party accounts plugin name!
    expect(empty.textContent?.toLowerCase()).not.toContain("nexus-accounts");
    fireEvent.click(screen.getByRole("button", { name: "Gateway" }));
    expect(onOpenSettings).toHaveBeenCalledWith("gateway");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "accounts_list")).toHaveLength(2));
  });

  it("lists compact account rows with attention and connection panels, and opens one account by id", async () => {
    const accounts = makeMockAccounts();
    for (const win of accounts[0]!.usage.windows) {
      win.resetsAt = new Date(Date.now() + 3600000).toISOString();
    }
    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    const { container } = render(<NexusManagerView backend={backend} />);

    const list = await screen.findByTestId("nexus-manager-accounts-section");
    const rows = within(list).getAllByRole("button");
    expect(rows.map((row) => row.getAttribute("data-account-ref"))).toEqual(["acc_01ALPHA", "acc_01BETA"]);
    expect(rows[0]!.textContent).toContain("estimator");
    expect(rows[0]!.textContent).toContain("Low · 8%");
    expect(rows[1]!.textContent).toContain("Open the harness to finish signing in");
    expect(rows[1]!.textContent).toContain("Sign-in needed");

    const attention = screen.getByTestId("nexus-manager-attention");
    expect(attention.textContent).toContain("8% left this week");
    expect(attention.textContent).toContain("Finish signing in outside Lens");
    expect(screen.getByText("Account connections")).toBeTruthy();

    // Zero login / OAuth / API-key forms, no old inline card controls
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByText(/Log in again/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pin to strip" })).toBeNull();

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter accounts" }), { target: { value: "estimator" } });
    expect(within(list).queryByText("Personal Agy")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter accounts" }), { target: { value: "missing" } });
    expect(screen.getByText("No accounts match this search.")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter accounts" }), { target: { value: "" } });

    fireEvent.click(screen.getByRole("button", { name: "Work Claude · Claude Code" }));
    const page = await screen.findByTestId("nexus-manager-account");
    expect(page.getAttribute("data-account-ref")).toBe("acc_01ALPHA");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Work Claude · Claude Code");
    expect(screen.getByText("Isolated on this machine")).toBeTruthy();
  });

  it("renames, pauses after a confirm, pins and detaches on the account page by id", async () => {
    const { backend, calls } = makeStubBackend({ providerAvailable: true, accounts: makeMockAccounts() });
    render(
      <NexusManagerView
        backend={backend}
        availableIdentities={[{ agentId: "agt_01ESTIMATOR", name: "estimator", role: "Builder · Lens" }]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Work Claude · Claude Code" }));
    expect(screen.getByText("Builder · Lens")).toBeTruthy();

    // Pin before rename — the pin stays keyed by the opaque account_ref.
    fireEvent.click(screen.getByRole("checkbox", { name: /Pin to usage strip/ }));
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01ALPHA"]);

    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Work Main" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ cmd: "accounts_rename", payload: { id: "acc_01ALPHA", label: "Work Main" } }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: /Work Main · Claude Code/ })).toBeTruthy();
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01ALPHA"]);

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(calls.some((c) => c.cmd === "accounts_pause")).toBe(false);
    expect(screen.getByText("New sessions will stop using Work Main.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm pause" }));
    await waitFor(() => expect(calls).toContainEqual({ cmd: "accounts_pause", payload: { id: "acc_01ALPHA" } }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(calls).toContainEqual({ cmd: "accounts_resume", payload: { id: "acc_01ALPHA" } }));

    fireEvent.click(screen.getByRole("button", { name: "Detach" }));
    expect(screen.getByText("From its next start, Nexus chooses the account estimator runs on. It can be another of your accounts.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Detach estimator" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "identity_detach_account",
        payload: { agentId: "agt_01ESTIMATOR", harness: "claude" },
      }),
    );
  });

  it("attaches through the focused dialog by agent id and lands on Identities", async () => {
    const { backend, calls } = makeStubBackend({ providerAvailable: true, accounts: makeMockAccounts() });
    render(
      <NexusManagerView
        backend={backend}
        availableIdentities={[
          { agentId: "agt_01ESTIMATOR", name: "estimator", harness: "claude" },
          { agentId: "agt_01COORDINATOR", name: "coordinator", harness: "antigravity" },
        ]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Personal Agy · Antigravity" }));
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    const dialog = await screen.findByTestId("nexus-manager-attach");
    expect(dialog.textContent).toContain("Choose which identity should use Personal Agy for new Antigravity sessions.");
    expect(dialog.textContent).toContain("Running sessions keep their original account.");
    fireEvent.change(within(dialog).getByLabelText("Agent identity"), { target: { value: "agt_01COORDINATOR" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach Personal Agy" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "identity_attach_account",
        payload: { agentId: "agt_01COORDINATOR", accountId: "acc_01BETA", replace: true },
      }),
    );
    const directory = await screen.findByTestId("nexus-manager-identities-section");
    expect(within(directory).getAllByText("Attached").length).toBeGreaterThanOrEqual(1);
  });

  it("groups allowance by harness, saves numeric thresholds and never draws an expired window", async () => {
    const accounts = makeMockAccounts();
    accounts[0]!.usage.windows[0]!.resetsAt = new Date(0).toISOString();
    accounts[0]!.usage.windows[1]!.resetsAt = new Date(Date.now() + 86400000).toISOString();
    const { backend, calls } = makeStubBackend({ providerAvailable: true, accounts });
    const { container } = render(<NexusManagerView backend={backend} initialSection="usage" />);
    const lead = await screen.findByTestId("nexus-manager-usage-lead");
    expect(lead.textContent).toContain("Work Claude is running low");
    expect(lead.textContent).toContain("8% of the weekly allowance remains.");
    const section = screen.getByTestId("nexus-manager-usage-section");
    expect(within(section).getByText("Claude Code")).toBeTruthy();
    // The elapsed 5-hour window draws no layer; the weekly one does.
    const meter = section.querySelector('[data-account-ref="acc_01ALPHA"] .nx-meter')!;
    expect([...meter.querySelectorAll("i")].map((i) => i.getAttribute("data-window"))).toEqual(["week"]);
    expect(within(section).getByText("No reading reported yet.")).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(calls).toContainEqual({ cmd: "accounts_refresh_usage", payload: { id: "acc_01BETA" } }));

    fireEvent.change(screen.getByLabelText("Warn below (%)"), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("Critical below (%)"), { target: { value: "40" } });
    fireEvent.click(screen.getByRole("button", { name: "Save thresholds" }));
    expect(screen.getByText("Critical below must be at least 1 and less than warn below.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Critical below (%)"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Save thresholds" }));
    expect(loadNexusManagerPreferences()).toMatchObject({ warnThreshold: 30, alertThreshold: 12 });
    expect(container.querySelector('input[type="range"]')).toBeNull();
  });

  it("edits the usage strip page: selectable notches, reorder and add by account id", async () => {
    const accounts = makeMockAccounts();
    accounts[1]!.status = "active";
    accounts[0]!.usage.windows.forEach((w) => (w.resetsAt = new Date(Date.now() + 7200000).toISOString()));
    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    render(<NexusManagerView backend={backend} initialSection="usage" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit strip" }));
    expect(screen.getByRole("heading", { level: 1, name: "Usage strip" })).toBeTruthy();
    const preview = screen.getByTestId("nexus-manager-strip-preview");
    fireEvent.click(within(preview).getByRole("button", { name: "Inspect Work Claude" }));
    expect(screen.getByTestId("nexus-manager-strip-detail").textContent).toContain("8%");
    fireEvent.click(screen.getByRole("button", { name: "Move Personal Agy earlier" }));
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01BETA", "acc_01ALPHA"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Show Work Claude" }));
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01BETA"]);
    fireEvent.click(screen.getByRole("checkbox", { name: /Work Claude/ }));
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01BETA", "acc_01ALPHA"]);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByRole("heading", { level: 1, name: "Allowance" })).toBeTruthy();
  });

  it("shows proxy routes, vault references and unavailable reports honestly", async () => {
    const { backend } = makeStubBackend({ providerAvailable: true, accounts: makeMockAccounts() });
    const invoke = backend.invoke as ReturnType<typeof vi.fn>;
    const base = invoke.getMockImplementation() as (cmd: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation(async (cmd: string, payload?: unknown) =>
      cmd === "voice_models"
        ? { cleanupModel: "codex", models: [{ type: "speech-to-text", name: "whisper", endpoint: "https://x.test", keyRef: "secret://transcription" }] }
        : base(cmd, payload),
    );
    const onOpenProfile = vi.fn();
    const onOpenSettings = vi.fn();
    render(
      <NexusManagerView
        backend={backend}
        initialSection="proxy"
        onOpenProfile={onOpenProfile}
        onOpenSettings={onOpenSettings}
        availableIdentities={[{ agentId: "agt_01ESTIMATOR", name: "estimator" }]}
        runtimes={[{ runtimeId: "r1", agentId: "agt_01ESTIMATOR", harness: "claude", presence: "online", active: true, startedAt: 1797400000 }]}
      />,
    );
    expect(await screen.findByText("estimator → Work Claude")).toBeTruthy();
    expect(screen.getByTestId("nexus-manager-proxy-activity").textContent).toContain("Request counts unavailable");
    fireEvent.click(screen.getByText("estimator → Work Claude"));
    expect(onOpenProfile).toHaveBeenCalledWith("agt_01ESTIMATOR");
    fireEvent.click(screen.getByRole("button", { name: /Policy details/ }));
    expect(screen.getByText("Routing follows the account chosen when the session started.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Secrets" }));
    const ref = await screen.findByText("Transcription");
    expect(screen.getByText("Waiting for vault")).toBeTruthy();
    expect(screen.getByText("Tool references")).toBeTruthy();
    fireEvent.click(ref);
    expect(onOpenSettings).toHaveBeenCalledWith("voice", "whisper");
  });

  it("keeps stale and elapsed windows distinct from live allowance", () => {
    const account = makeMockAccounts()[0]!;
    const now = Date.parse("2026-12-15T00:00:00Z") / 1000;
    const live = accountReadings(account, now, false);
    expect(live.layers.map(w => w.series)).toEqual(["week"]);
    expect(live.windows[0]!.amount).toBe("Awaiting update");
    expect(live.windows[1]!.amount).toBe("8% left");
    const failed = accountReadings(account, now, true);
    expect(failed.windows[1]!.amount).toBe("Last known 8% left");
    expect(failed.windows[1]!.countdown).toBe("");
    expect(accountReadings(account, now + 604800, false).layers).toEqual([]);
  });

  it("keeps separate meters and reset times for identically named accounts on one provider", async () => {
    const accounts = makeMockAccounts();
    accounts.forEach((a, i) => {
      a.status = "active";
      a.harness = "codex";
      a.label = "Work";
      a.usage.windows = [{ weekly: true, label: "Week", percentLeft: i ? 27 : 81,
        resetsAt: new Date(Date.now() + (i ? 4.5 : 2.5) * 3600000).toISOString() }];
    });
    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    const Strip = makeNexusUsageStrip({ ctx: { backend } } as never);
    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const meters = () => [...trigger.querySelectorAll(".lens-rl-meter")];
    const labels = () => meters().map(el => el.getAttribute("aria-label"));
    expect(labels()).toEqual([expect.stringMatching(/Codex 1 · Work.*81% left.*2h/),
      expect.stringMatching(/Codex 2 · Work.*27% left.*4h/)]);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Edit strip" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Codex 2 · Work earlier" }));
    expect(meters().map(el => el.getAttribute("data-account-ref"))).toEqual(["acc_01BETA", "acc_01ALPHA"]);
    fireEvent.click(screen.getByRole("button", { name: "Remove Codex 1 · Work" }));
    expect(labels()).toEqual([expect.stringMatching(/Codex 2 · Work.*27% left.*4h/)]);
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(["acc_01BETA"]);
  });

  it("only requests missing supported readings once per account during the cooldown", async () => {
    const accounts = makeMockAccounts();
    accounts[1]!.status = "active";
    const { backend, calls } = makeStubBackend({ providerAvailable: true, accounts });
    const Strip = makeNexusUsageStrip({ ctx: { backend } } as never);
    const first = render(<Strip />);
    await screen.findByTestId("nexus-usage-strip");
    first.unmount();
    render(<Strip />);
    await screen.findByTestId("nexus-usage-strip");
    expect(calls.filter(c => c.cmd === "accounts_refresh_usage").map(c => c.payload))
      .toEqual([{ id: "acc_01BETA" }]);
  });

  it("restores per-account layers, countdowns, editing and focus without merging account IDs", async () => {
    const accounts = makeMockAccounts();
    accounts[1]!.status = "active";
    accounts[0]!.usage.windows.forEach(w => w.resetsAt = new Date(Date.now() + 7200000).toISOString());
    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    const Strip = makeNexusUsageStrip({ ctx: { backend } } as never);
    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const ids = () => Array.from(trigger.querySelectorAll("[data-account-ref]"), el => el.getAttribute("data-account-ref"));
    expect(ids()).toEqual(["acc_01ALPHA", "acc_01BETA"]);
    expect([...trigger.querySelectorAll("[data-window]")].map(e => e.getAttribute("data-window")))
      .toEqual(["five-hours", "week"]);
    expect(trigger.querySelectorAll("[data-unavailable=true]")).toHaveLength(1);
    fireEvent.click(trigger);
    expect(screen.getByText("Usage unavailable")).toBeTruthy();
    expect(screen.getAllByText(/Resets in/).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole("button", { name: "Edit strip" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Personal Agy earlier" }));
    expect(ids()).toEqual(["acc_01BETA", "acc_01ALPHA"]);
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual(ids());
    fireEvent.click(screen.getByRole("button", { name: "Remove Work Claude" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Personal Agy" }));
    expect(ids()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Add Work Claude" }));
    expect(ids()).toEqual(["acc_01ALPHA"]);
    fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
    expect(ids()).toHaveLength(2);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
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
    accounts[0]!.usage.windows.forEach(w => w.resetsAt = null);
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

  it("constrains the Attach an account dialog, footer button, and long error text inside its pane", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const kitCss = fs.readFileSync(
      path.resolve(__dirname, "components/kit/nexusKit.css"),
      "utf8",
    );
    const mgrCss = fs.readFileSync(
      path.resolve(__dirname, "components/nexusManager.css"),
      "utf8",
    );
    expect(kitCss).toMatch(/\.nx-page\s+\.nx-focus\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    expect(kitCss).toMatch(/\.nx-page\s+\.nx-focus\s*\{[^}]*max-width:\s*100%/s);
    expect(kitCss).toMatch(/\.nx-focus-foot\s+\.lens-button\s*\{[^}]*max-width:\s*100%/s);
    expect(mgrCss).toMatch(/\.nx-mgr-error\s*\{[^}]*overflow-wrap:\s*anywhere/s);

    const accounts = makeMockAccounts();
    const { backend } = makeStubBackend({ providerAvailable: true, accounts });
    const invoke = backend.invoke as ReturnType<typeof vi.fn>;
    const base = invoke.getMockImplementation() as (cmd: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "identity_attach_account") {
        throw new Error(
          "nexus gateway 503: Official 'identities' plugin is not installed or enabled — run 'nexus plugins add <identities-pkg>'",
        );
      }
      return base(cmd, payload);
    });

    render(
      <NexusManagerView
        backend={backend}
        availableIdentities={[{ agentId: "agt_01COORDINATOR", name: "coordinator", harness: "antigravity" }]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Personal Agy · Antigravity" }));
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    const card = await screen.findByTestId("nexus-manager-attach");
    expect(card.className).toContain("nx-focus");
    fireEvent.click(within(card).getByRole("button", { name: "Attach Personal Agy" }));
    const alert = await screen.findByRole("alert");
    expect(alert.className).toContain("nx-mgr-error");
    expect(alert.textContent).toContain("nexus gateway 503");
  });
});
