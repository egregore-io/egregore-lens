// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { bindSettingsLinkOpener } from "@/ui/features/app-pages/settings/settingsLinks";
import { MachinesDevicesDeco } from "./MachinesDevicesDeco";
import { makeDashboard, makeNexusSettings } from "./components/Dashboard";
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
    delete document.documentElement.dataset.lensTheme;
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
    document.documentElement.dataset.lensTheme = "obsidian-deco";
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
    delete document.documentElement.dataset.lensTheme;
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
});
