// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { bindSettingsLinkOpener } from "@/ui/features/app-pages/settings/settingsLinks";
import { MachinesDevicesDeco } from "./MachinesDevicesDeco";
import { makeDashboard } from "./components/Dashboard";
import { makeNexusSettings } from "./components/NexusSettingsSurface";
import {
  consumePendingMachinesSettingsIntent,
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
  openMachineInSettingsCommand,
  setPendingMachinesSettingsIntent,
} from "./nexusSettingsCommands";
import { DevicesStore, setDevicesStoreForTest } from "./devicesStore";
import { PeerLinksStore, setPeerLinksStoreForTest } from "./peerLinksStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

vi.mock("@/ui/design/primitives/display/LineFigure", () => ({
  LineFigure: ({ className, label }: { className?: string; label?: string }) => (
    <div className={className} aria-label={label} data-testid="line-figure" />
  ),
}));

function makeMockUi(
  invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
  }),
) {
  let snap: NexusSnapshot = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
    } as NexusSnapshot["status"],
    members: [
      {
        name: "Builder",
        kind: "agent",
        agent: "claude",
        agentId: "ag-1",
        sessionId: "sess-1",
        presence: "busy",
      },
      {
        name: "RemoteHelper",
        kind: "agent",
        agent: "codex",
        agentId: "ag-remote",
        sessionId: "sess-r",
        presence: "online",
        remote: true,
        node: "builder-1",
      },
    ],
    runtimes: [],
    threads: [{ name: "general", unread: 0, members: [] }],
    avatars: new Map(),
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;

  const listeners = new Set<() => void>();
  const invoke = vi.fn(invokeImpl);
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      refresh: vi.fn(async () => {}),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface: vi.fn() },
    },
    openConversation: vi.fn(),
    needsFirstBoot: () => false,
    showFirstBootWizard: () => false,
    onIdentityChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
  } as unknown as NexusUi;

  const setMembers = (members: NexusSnapshot["members"]) => {
    snap = { ...snap, members } as NexusSnapshot;
    for (const listener of listeners) listener();
  };

  return { ui, invoke, setMembers };
}

describe("MachinesDevicesDeco", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.lensLayout;
    consumePendingMachinesSettingsIntent();
    while (cleanups.length) cleanups.pop()?.();
  });

  function installStores(ui: NexusUi, pairing?: { ready: boolean; relayBlind: boolean }) {
    const now = Date.now();
    setDevicesStoreForTest(
      ui,
      new DevicesStore({
        readDevices: async () => ({
          overview: {
            nodeId: "n_local",
            keyEpoch: 1,
            signingFingerprint: "abcd1234efgh5678ijkl",
            publicKeySpkiB64: "pk",
            remoteAccess: {
              enabled: true,
              carrierMode: "direct",
              publicUrl: null,
              relayUrl: null,
              policyRevision: 2,
              ...(pairing ? { pairing } : {}),
              updatedAt: now - 60_000,
            },
            devices: [
              {
                deviceId: "dev_phone",
                label: "Pocket Phone",
                deviceKind: "phone",
                role: "device",
                status: "active",
                scopes: ["read", "message"],
                createdAt: now - 86_400_000,
                approvedAt: now - 86_400_000,
                lastSeenAt: now - 30_000,
              },
              {
                deviceId: "pk_1",
                label: "Primary passkey",
                deviceKind: "phone",
                role: "owner",
                status: "active",
                scopes: ["read", "message"],
                createdAt: now - 86_400_000,
                approvedAt: now - 86_400_000,
                lastSeenAt: now - 120_000,
              },
            ],
            enrollments: [
              {
                enrollmentId: "enr_1",
                label: "New phone",
                deviceKind: "phone",
                status: "claimed",
                confirmationCode: "482107",
                createdAt: now - 60_000,
                claimedAt: now - 60_000,
              },
            ],
          } as never,
          ownerAuth: { ownerEnrolled: true } as never,
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setPeerLinksStoreForTest(
      ui,
      new PeerLinksStore({
        readLinksAndInvites: async () => ({
          localNode: "This computer",
          ownerName: "Operator",
          fingerprint: "abcd1234efgh5678",
          localNexusVersion: "0.3.3",
          links: [
            {
              node: "builder-1",
              mode: "owner",
              status: "connected",
              remoteAgentCount: 1,
              queuedDmCount: 0,
              lastConnectedAt: now - 10_000,
              remoteNexusVersion: "0.3.3",
            },
            {
              node: "other-computer",
              mode: "owner",
              status: "disconnected",
              remoteAgentCount: 2,
              queuedDmCount: 0,
              lastDisconnectedAt: now - 2 * 3_600_000,
              lastError: "peer liveness probe timed out",
              remoteNexusVersion: "0.3.3",
            },
          ] as never,
          invites: [],
        }),
        readLinkDetail: async () => ({ sharedThreads: [] }) as never,
        subscribeInvalidation: () => () => {},
      }),
    );
    cleanups.push(() => {
      setDevicesStoreForTest(ui, null);
      setPeerLinksStoreForTest(ui, null);
    });
  }

  it("renders Map, Cards, and List views and requires explicit Egregore relay consent before Save activates", async () => {
    const { ui, invoke } = makeMockUi();
    installStores(ui);

    await act(async () => {
      render(<MachinesDevicesDeco ui={ui} />);
      await Promise.resolve();
    });

    expect(screen.getByTestId("reach-map-view")).toBeTruthy();
    expect(screen.getByText("Machines and Devices")).toBeTruthy();
    expect(screen.getByText(/1 asks to connect/i)).toBeTruthy();

    // Switch to Cards
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cards" }));
    });
    expect(screen.getByTestId("reach-cards-view")).toBeTruthy();
    expect(screen.getByText("New phone asks to connect")).toBeTruthy();
    expect(screen.getByText("482 107")).toBeTruthy();

    // Open The way in from List view and verify Egregore relay consent gate
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "List" }));
    });
    expect(screen.getByTestId("reach-list-view")).toBeTruthy();
    expect(screen.getByTestId("reach-detail-door")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Egregore relay/i }));
    });
    const saveBtn = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(screen.getByText(/goes\s+through the Egregore relay/i)).toBeTruthy();
    // Nobody has proven yet that the relay cannot read along, so the page does not promise it.
    expect(screen.queryByText(/cannot read/i)).toBeNull();

    const consentCheckbox = screen
      .getByTestId("reach-relay-consent")
      .querySelector("input") as HTMLInputElement;
    await act(async () => {
      fireEvent.click(consentCheckbox);
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(saveBtn);
    });
    expect(invoke).toHaveBeenCalledWith(
      "remote_access_update",
      expect.objectContaining({
        carrierMode: "relay",
        relayConsentAccepted: true,
      }),
    );
  });

  it("keeps invite codes strictly local to the Add sheet and clears them on close", async () => {
    const { ui } = makeMockUi();
    installStores(ui);

    await act(async () => {
      render(<MachinesDevicesDeco ui={ui} />);
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Join with an invitation/i }));
    });
    const input = screen.getByPlaceholderText("Paste invitation code") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: "inv_LocalSecretOnly999" } });
    });
    expect(input.value).toBe("inv_LocalSecretOnly999");

    // Close and re-open: secret is completely gone
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Join with an invitation/i }));
    });
    const reopened = screen.getByPlaceholderText("Paste invitation code") as HTMLInputElement;
    expect(reopened.value).toBe("");
  });

  it("deep-links directly to an unreachable machine detail page showing since when it can't be reached and Remove link", async () => {
    const { ui } = makeMockUi();
    installStores(ui);
    setPendingMachinesSettingsIntent({ node: "other-computer" });

    await act(async () => {
      render(<MachinesDevicesDeco ui={ui} />);
      await Promise.resolve();
    });

    const detail = screen.getByTestId("reach-detail-machine");
    expect(screen.getByRole("heading", { name: "other-computer" })).toBeTruthy();
    expect(detail.textContent).toMatch(/Can't be reached since /i);
    expect(detail.textContent).toContain("It does not answer. It may be off, asleep or without internet.");
    expect(screen.getAllByRole("button", { name: "Remove link" })).toHaveLength(1);

    // Switching to another machine while already mounted opens that machine immediately.
    await act(async () => {
      openMachineInSettingsCommand(ui, "builder-1");
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "builder-1" })).toBeTruthy();
  });

  it("does not jump back to initialNode after closing the sheet or selecting another machine when roster data changes", async () => {
    const { ui, setMembers } = makeMockUi();
    installStores(ui);

    await act(async () => {
      render(<MachinesDevicesDeco ui={ui} initialNode="other-computer" />);
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "other-computer" })).toBeTruthy();

    // User closes the sheet; subsequent roster update must keep it closed.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    });
    expect(screen.queryByTestId("reach-detail-machine")).toBeNull();

    await act(async () => {
      setMembers([
        ...ui.store.getSnapshot().members,
        {
          name: "Watcher",
          kind: "agent",
          agent: "claude",
          agentId: "ag-2",
          sessionId: "sess-2",
          presence: "online",
        } as NexusSnapshot["members"][number],
      ]);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("reach-detail-machine")).toBeNull();

    // User opens another machine; subsequent roster update must stay on builder-1.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /builder-1/i }));
    });
    expect(screen.getByRole("heading", { name: "builder-1" })).toBeTruthy();

    await act(async () => {
      setMembers([...ui.store.getSnapshot().members]);
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "builder-1" })).toBeTruthy();
  });

  it("does not let Dashboard's background MachinesDevicesDeco steal the Settings deep-link intent", async () => {
    document.documentElement.dataset.lensLayout = "quiet";
    const { ui } = makeMockUi();
    installStores(ui);
    const Dashboard = makeDashboard(ui);
    const SettingsPage = makeNexusSettings(ui);

    const openedTargets: unknown[] = [];
    const unbind = bindSettingsLinkOpener((target) => {
      openedTargets.push(target);
      return true;
    });
    cleanups.push(unbind);

    await act(async () => {
      render(
        <Dashboard
          params={{ view: "links", node: "other-computer" }}
          active
          updateParams={() => {}}
        />,
      );
      await Promise.resolve();
    });

    expect(openedTargets).toEqual([{ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID }]);

    // Now Settings mounts while Dashboard may still be mounted in the background:
    // Settings must receive and open other-computer rather than finding an empty intent.
    let settingsContainer!: HTMLElement;
    await act(async () => {
      const rendered = render(
        <SettingsPage
          params={{ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID }}
          active
          updateParams={() => {}}
        />,
      );
      settingsContainer = rendered.container;
      await Promise.resolve();
    });

    const settingsScope = within(settingsContainer);
    expect(settingsScope.getByTestId("reach-detail-machine")).toBeTruthy();
    expect(settingsScope.getByRole("heading", { name: "other-computer" })).toBeTruthy();
  });

  it("opens the unreachable machine page and consumes the pending intent in non-Deco themes", async () => {
    delete document.documentElement.dataset.lensLayout;
    const now = Date.now();
    const { ui } = makeMockUi(async (cmd) => {
      if (cmd === "links_list") {
        return {
          localNode: "This computer",
          ownerName: "Operator",
          fingerprint: "abcd1234efgh5678",
          localNexusVersion: "0.3.3",
          links: [
            {
              node: "other-computer",
              direction: "outbound",
              mode: "owner",
              status: "disconnected",
              generation: 1,
              rosterSynced: false,
              rosterRevision: 1,
              remoteAgentCount: 2,
              queuedDmCount: 0,
              lastDisconnectedAt: now - 2 * 3_600_000,
              remoteNexusVersion: "0.3.3",
              createdAt: now - 86_400_000,
              updatedAt: now,
            },
          ],
        };
      }
      if (cmd === "link_invites_list") {
        return { invites: [] };
      }
      if (cmd === "link_detail" || cmd === "link_threads_list") {
        return { sharedThreads: [] };
      }
      if (cmd === "devices_overview") {
        return {
          nodeId: "n_local",
          keyEpoch: 1,
          signingFingerprint: "abcd1234efgh5678ijkl",
          publicKeySpkiB64: "pk",
          remoteAccess: {
            enabled: true,
            carrierMode: "direct",
            publicUrl: null,
            relayUrl: null,
            policyRevision: 2,
            updatedAt: now - 60_000,
          },
          devices: [],
          enrollments: [],
        };
      }
      if (cmd === "owner_auth_status") {
        return { ownerEnrolled: true };
      }
      return { ok: true };
    });
    installStores(ui);
    const SettingsPage = makeNexusSettings(ui);

    setPendingMachinesSettingsIntent({ node: "other-computer" });
    await act(async () => {
      render(
        <SettingsPage
          params={{ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID }}
          active
          updateParams={() => {}}
        />,
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("nexus-machine-connection-other-computer")).toBeTruthy();
    });
    expect(screen.getByTestId("nexus-machine-unreachable-note").textContent).toMatch(
      /Can't be reached since /i,
    );
    expect(screen.getByRole("button", { name: "Remove link" })).toBeTruthy();
    expect(consumePendingMachinesSettingsIntent()).toBeNull();
  });

  it("asks for Egregore relay consent on first switch-on, skips consent on second switch-on, handles refusal and already-open state, and hides raw errors", async () => {
    const { OPT_IN_EGREGORE_RELAY_URL } = await import("./ownerAuthPolicy");
    const relayHost = new URL(OPT_IN_EGREGORE_RELAY_URL).host;
    const now = Date.now();

    function setupRelayCase(opts: {
      enabled: boolean;
      relayUrl?: string;
      relayConsentAt?: number | null;
      relayConsentHost?: string | null;
      connectedMachine?: boolean;
      invokeImpl?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    }) {
      const { ui, invoke } = makeMockUi(opts.invokeImpl);
      setDevicesStoreForTest(
        ui,
        new DevicesStore({
          readDevices: async () => ({
            overview: {
              nodeId: "n_local",
              keyEpoch: 1,
              signingFingerprint: "abcd1234efgh5678ijkl",
              publicKeySpkiB64: "pk",
              remoteAccess: {
                enabled: opts.enabled,
                carrierMode: "relay",
                publicUrl: null,
                relayUrl: opts.relayUrl ?? OPT_IN_EGREGORE_RELAY_URL,
                relayConsentAt: opts.relayConsentAt ?? null,
                relayConsentHost: opts.relayConsentHost ?? null,
                policyRevision: 1,
                updatedAt: now - 60_000,
              },
              devices: [],
              enrollments: [],
            } as never,
            ownerAuth: { ownerEnrolled: false } as never,
          }),
          subscribeInvalidation: () => () => {},
        }),
      );
      setPeerLinksStoreForTest(
        ui,
        new PeerLinksStore({
          readLinksAndInvites: async () => ({
            localNode: "workstation",
            ownerName: "Operator",
            fingerprint: "abcd1234efgh5678",
            localNexusVersion: "0.3.9",
            links: (opts.connectedMachine
              ? [
                  {
                    node: "builder-1",
                    mode: "owner",
                    status: "connected",
                    remoteAgentCount: 2,
                    queuedDmCount: 0,
                    lastConnectedAt: now - 10_000,
                    remoteNexusVersion: "0.3.9",
                  },
                ]
              : []) as never,
            invites: [],
          }),
          readLinkDetail: async () => ({ sharedThreads: [] }) as never,
          subscribeInvalidation: () => () => {},
        }),
      );
      cleanups.push(() => {
        setDevicesStoreForTest(ui, null);
        setPeerLinksStoreForTest(ui, null);
      });
      return { ui, invoke };
    }

    // 1. First time: switch is OFF without prior consent, linked computer IS connected.
    //    Header separates linked computers from phones/browsers (never "0 connected").
    //    Flipping the switch opens the shared OpenTheWay sheet, and "Not now" refuses cleanly.
    const firstCase = setupRelayCase({ enabled: false, connectedMachine: true });
    await act(async () => {
      render(<MachinesDevicesDeco ui={firstCase.ui} />);
      await Promise.resolve();
    });
    const statusText = screen.getByTestId("reach-status-summary").textContent ?? "";
    expect(statusText).toContain("1 linked computer");
    expect(statusText).toContain("Phones and browsers closed");
    expect(statusText).not.toMatch(/\b0 connected\b/i);
    expect(screen.getByText("Phones & browsers")).toBeTruthy();

    const firstSwitch = screen.getByRole("switch", { name: "Toggle the way in" });
    await act(async () => {
      fireEvent.click(firstSwitch);
    });
    expect(firstCase.invoke).not.toHaveBeenCalled();
    const consentSheet = screen.getByTestId("reach-open-way");
    expect(consentSheet.textContent).toContain("This goes through the Egregore relay");
    expect(consentSheet.textContent).toContain("We do not read your data");

    // Refused ("Not now"): sheet closes, no network call made, switch stays off.
    await act(async () => {
      fireEvent.click(within(consentSheet).getByRole("button", { name: "Not now" }));
    });
    expect(screen.queryByTestId("reach-open-way")).toBeNull();
    expect(firstCase.invoke).not.toHaveBeenCalled();
    expect(firstSwitch.getAttribute("aria-checked")).toBe("false");

    // Re-open and click "Continue": sends explicit relayConsentAccepted=true and closes sheet.
    await act(async () => {
      fireEvent.click(firstSwitch);
    });
    await act(async () => {
      fireEvent.click(
        within(screen.getByTestId("reach-open-way")).getByRole("button", { name: "Continue" }),
      );
    });
    expect(firstCase.invoke).toHaveBeenCalledWith(
      "remote_access_update",
      expect.objectContaining({
        enabled: true,
        carrierMode: "relay",
        relayConsentAccepted: true,
      }),
    );
    expect(screen.queryByTestId("reach-open-way")).toBeNull();
    cleanup();

    // 2. Second time: prior consent already stored for this relay host -> switches directly without asking.
    const secondCase = setupRelayCase({
      enabled: false,
      relayConsentAt: now - 10_000,
      relayConsentHost: relayHost,
    });
    await act(async () => {
      render(<MachinesDevicesDeco ui={secondCase.ui} />);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Toggle the way in" }));
    });
    expect(screen.queryByTestId("reach-open-way")).toBeNull();
    expect(secondCase.invoke).toHaveBeenCalledWith(
      "remote_access_update",
      expect.objectContaining({ enabled: true }),
    );
    cleanup();

    // 3. Already open: switch toggles off directly without prompting.
    const openCase = setupRelayCase({
      enabled: true,
      relayConsentAt: now - 10_000,
      relayConsentHost: relayHost,
    });
    await act(async () => {
      render(<MachinesDevicesDeco ui={openCase.ui} />);
      await Promise.resolve();
    });
    const openSwitch = screen.getByRole("switch", { name: "Toggle the way in" });
    expect(openSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      fireEvent.click(openSwitch);
    });
    expect(screen.queryByTestId("reach-open-way")).toBeNull();
    expect(openCase.invoke).toHaveBeenCalledWith(
      "remote_access_update",
      expect.objectContaining({ enabled: false }),
    );
    cleanup();

    // 4. Raw backend error: never shows bracketed error code or field name on the page.
    const errorCase = setupRelayCase({
      enabled: false,
      relayConsentAt: now - 10_000,
      relayConsentHost: relayHost,
      invokeImpl: async () => {
        throw new Error("[remote_access_sync_failed] carrierMode=relay failed");
      },
    });
    await act(async () => {
      render(<MachinesDevicesDeco ui={errorCase.ui} />);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Toggle the way in" }));
    });
    const noticeText = screen.getByTestId("reach-notice").textContent ?? "";
    expect(noticeText).not.toContain("remote_access_sync_failed");
    expect(noticeText).not.toContain("carrierMode");
    expect(noticeText).toContain("Could not complete that action");
    cleanup();

    // 5. Stale overview fallback on a self-hosted relay: Nexus rejects toggle with
    //    relay_consent_required even though cached state thought consent existed.
    //    OpenTheWay must show consent for the selected host with "Continue" and
    //    submit relayConsentAccepted=true while retaining the exact relay address.
    const selfHostedUrl = "https://relay.company.example";
    let selfHostedCalls = 0;
    const fallbackCase = setupRelayCase({
      enabled: false,
      relayUrl: selfHostedUrl,
      relayConsentAt: now - 10_000,
      relayConsentHost: "relay.company.example",
      invokeImpl: async (cmd, args) => {
        if (cmd === "remote_access_update") {
          selfHostedCalls += 1;
          if (selfHostedCalls === 1) {
            throw new Error(
              "[relay_consent_required] explicit relayConsentAccepted=true is required to enable relay mode",
            );
          }
          expect(args).toEqual(
            expect.objectContaining({
              enabled: true,
              carrierMode: "relay",
              relayUrl: selfHostedUrl,
              relayConsentAccepted: true,
            }),
          );
        }
        return { ok: true };
      },
    });
    await act(async () => {
      render(<MachinesDevicesDeco ui={fallbackCase.ui} />);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Toggle the way in" }));
    });
    const staleSheet = screen.getByTestId("reach-open-way");
    expect(screen.queryByTestId("reach-notice")).toBeNull();
    expect(staleSheet.textContent).toContain("This goes through your relay");
    expect(staleSheet.textContent).toContain("relay.company.example");
    expect(within(staleSheet).queryByRole("button", { name: "Open it" })).toBeNull();

    await act(async () => {
      fireEvent.click(within(staleSheet).getByRole("button", { name: "Continue" }));
    });
    expect(selfHostedCalls).toBe(2);
    expect(fallbackCase.invoke).toHaveBeenLastCalledWith(
      "remote_access_update",
      expect.objectContaining({
        enabled: true,
        carrierMode: "relay",
        relayUrl: selfHostedUrl,
        relayConsentAccepted: true,
      }),
    );
    expect(screen.queryByTestId("reach-open-way")).toBeNull();
  });

  it("shows a clear Gateway-needed notice when local Gateway is off, keeping auth and wrong-source errors distinct", async () => {
    const setupErrorCase = (errorText: string) => {
      const { ui } = makeMockUi();
      setDevicesStoreForTest(
        ui,
        new DevicesStore({
          readDevices: async () => {
            throw new Error(errorText);
          },
          subscribeInvalidation: () => () => {},
        }),
      );
      setPeerLinksStoreForTest(
        ui,
        new PeerLinksStore({
          readLinksAndInvites: async () => {
            throw new Error(errorText);
          },
          readLinkDetail: async () => null,
          subscribeInvalidation: () => () => {},
        }),
      );
      return ui;
    };

    const offUi = setupErrorCase("Start the local Gateway to use this feature.");
    const first = render(<MachinesDevicesDeco ui={offUi} />);
    await waitFor(() => {
      expect(screen.getByTestId("reach-gateway-needed")).toBeTruthy();
    });
    expect(screen.getByTestId("reach-gateway-needed").textContent).toMatch(
      /Start the local Gateway/i,
    );
    expect(screen.queryByTestId("reach-load-error")).toBeNull();
    first.unmount();

    const authUi = setupErrorCase("HTTP 401: not logged in");
    const second = render(<MachinesDevicesDeco ui={authUi} />);
    await waitFor(() => {
      expect(screen.getByTestId("reach-load-error")).toBeTruthy();
    });
    expect(screen.queryByTestId("reach-gateway-needed")).toBeNull();
    expect(screen.getByTestId("reach-load-error").textContent).not.toMatch(
      /Start the local Gateway/i,
    );
    second.unmount();

    const sourceUi = setupErrorCase("link/thread gateway no longer matches the captured gateway");
    render(<MachinesDevicesDeco ui={sourceUi} />);
    await waitFor(() => {
      expect(screen.getByTestId("reach-load-error")).toBeTruthy();
    });
    expect(screen.queryByTestId("reach-gateway-needed")).toBeNull();
    expect(screen.getByTestId("reach-load-error").textContent).toMatch(/no longer matches/i);
  });

  it("opens cleanly with Gateway off in bridge mode, shows local agents and Gateway-needed notice, and makes zero backend calls", async () => {
    const invoke = vi.fn(async () => ({}));
    const snap: NexusSnapshot = {
      loading: false,
      gatewayOffline: false,
      status: {
        connected: true,
        gatewayUrl: "bridge://local",
        recordingMode: "bridge",
        writeAuthenticated: true,
      } as NexusSnapshot["status"],
      members: [
        {
          name: "Builder",
          kind: "agent",
          agent: "claude",
          agentId: "ag-1",
          sessionId: "sess-1",
          presence: "online",
        },
      ],
      runtimes: [],
      threads: [{ name: "general", unread: 0, members: [] }],
      avatars: new Map(),
      sourceEpoch: 1,
    } as unknown as NexusSnapshot;
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        refresh: vi.fn(async () => {}),
      },
      ctx: {
        backend: { invoke },
        nav: { openSurface: vi.fn() },
      },
      openConversation: vi.fn(),
      needsFirstBoot: () => false,
      showFirstBootWizard: () => false,
      onIdentityChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
    } as unknown as NexusUi;

    render(<MachinesDevicesDeco ui={ui} />);
    await waitFor(() => {
      expect(screen.getByTestId("reach-gateway-needed")).toBeTruthy();
    });
    expect(screen.getByTestId("reach-gateway-needed").textContent).toMatch(
      /Start the local Gateway/i,
    );
    expect(screen.getByText(/^This computer$/)).toBeTruthy();
    expect(screen.getByText(/1 agent/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Add$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole("switch", { name: /Toggle the way in/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    cleanup();

    // When bridge mode coexists with a proven live localGatewayUrl, Machines & Devices stays active and uses that address.
    const liveInvoke = vi.fn(async (cmd: string) => {
      if (cmd === "devices_overview") {
        return {
          nodeId: "n_live",
          keyEpoch: 1,
          signingFingerprint: "fp_live",
          publicKeySpkiB64: "pk",
          remoteAccess: {
            enabled: false,
            carrierMode: "direct",
            publicUrl: null,
            relayUrl: null,
            policyRevision: 1,
            updatedAt: 1,
          },
          devices: [],
          enrollments: [],
        };
      }
      if (cmd === "owner_auth_state") {
        return { nodeId: "n_live", keyEpoch: 1, ownerEnrolled: false, remoteAccessEnabled: false };
      }
      if (cmd === "links_list") {
        return { node: "desk", ownerName: "Operator", fingerprint: "fp_live", localNexusVersion: "0.3.9", links: [] };
      }
      if (cmd === "link_invites_list") return { invites: [] };
      return { ok: true };
    });
    const liveSnap: NexusSnapshot = {
      ...snap,
      status: {
        connected: true,
        gatewayUrl: "bridge://local",
        localGatewayUrl: "http://127.0.0.1:4788",
        recordingMode: "bridge",
        writeAuthenticated: true,
      } as NexusSnapshot["status"],
    };
    const liveUi = {
      ...ui,
      store: { ...ui.store, getSnapshot: () => liveSnap },
      ctx: { ...ui.ctx, backend: { invoke: liveInvoke } },
    } as unknown as NexusUi;
    render(<MachinesDevicesDeco ui={liveUi} />);
    await waitFor(() => {
      expect(liveInvoke).toHaveBeenCalledWith("devices_overview", {
        expectedGatewayUrl: "http://127.0.0.1:4788",
      });
    });
    expect(screen.queryByTestId("reach-gateway-needed")).toBeNull();
    expect((screen.getByRole("button", { name: /^Add$/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});
