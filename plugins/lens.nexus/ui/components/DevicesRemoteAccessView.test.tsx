// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import type {
  DeviceEnrollment,
  DevicesOverview,
  DeviceScope,
  IssuedEnrollment,
  OwnerDevice,
  RemoteAccessCarrierMode,
} from "../devicesApi";
import { DevicesRemoteAccessView } from "./DevicesRemoteAccessView";
import { makeDashboard } from "./Dashboard";
import { NexusSettingsView } from "./NexusSettingsView";
import { PeerLinksView } from "./PeerLinksView";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeSnapshot(gatewayUrl = "http://127.0.0.1:4551"): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      writeAuthenticated: true,
      gatewayUrl,
    },
    threads: [],
    members: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}

function createHarness(initial?: Partial<DevicesOverview>) {
  const now = Date.now();
  let state: DevicesOverview = {
    nodeId: "agent-box",
    keyEpoch: 2,
    signingFingerprint: "ED25519: 9A4E·C21B·7F03·8D61",
    publicKeySpkiB64: "MCowBQYDK2VwAyEA",
    remoteAccess: {
      enabled: false,
      carrierMode: "proxy",
      publicUrl: "https://nexus.agent-box.ts.net",
      relayUrl: null,
      policyRevision: 4,
      updatedAt: now - 60_000,
    },
    devices: [
      {
        deviceId: "dev_iphone",
        label: "Earl's iPhone",
        deviceKind: "phone",
        authKind: "webauthn_es256",
        publicKeySpkiB64: "MFkw",
        publicKeyFingerprint: "fp_iphone",
        credentialId: "cred_1",
        keyEpoch: 2,
        status: "active",
        scopes: ["read"],
        createdAt: now - 3600_000,
        approvedAt: now - 3500_000,
        lastSeenAt: now - 120_000,
        revokedAt: null,
        revokedReason: null,
      },
      {
        deviceId: "dev_ipad_revoked",
        label: "Earl's iPad Mini",
        deviceKind: "phone",
        authKind: "webauthn_es256",
        publicKeySpkiB64: "MFkw2",
        publicKeyFingerprint: "fp_ipad",
        credentialId: "cred_2",
        keyEpoch: 1,
        status: "revoked",
        scopes: ["read"],
        createdAt: now - 7200_000,
        approvedAt: now - 7100_000,
        lastSeenAt: now - 5400_000,
        revokedAt: now - 3600_000,
        revokedReason: "Immediate session termination enforced",
      },
    ],
    enrollments: [
      {
        enrollmentId: "denr_waiting",
        confirmationCode: "K7M-492",
        label: "Earl's iPhone 16 Pro",
        deviceKind: "phone",
        authKind: "webauthn_es256",
        publicKeyFingerprint: "fp_16pro",
        credentialId: "cred_16pro",
        status: "claimed",
        expiresAt: now + 300_000,
        createdAt: now - 30_000,
        claimedAt: now - 18_000,
        resolvedAt: null,
        approvedDeviceId: null,
      },
    ],
    ...initial,
  };

  let seq = 1;
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "devices_overview") {
      return structuredClone(state);
    }
    if (cmd === "remote_access_get") {
      return {
        ...state.remoteAccess,
        nodeId: state.nodeId,
        keyEpoch: state.keyEpoch,
        signingFingerprint: state.signingFingerprint,
      };
    }
    if (cmd === "remote_access_update") {
      state = {
        ...state,
        remoteAccess: {
          enabled: Boolean(args?.enabled),
          carrierMode:
            (args?.carrierMode as RemoteAccessCarrierMode | undefined) ??
            state.remoteAccess.carrierMode,
          publicUrl:
            "publicUrl" in (args ?? {})
              ? ((args?.publicUrl as string | null) ?? null)
              : state.remoteAccess.publicUrl,
          relayUrl:
            "relayUrl" in (args ?? {})
              ? ((args?.relayUrl as string | null) ?? null)
              : state.remoteAccess.relayUrl,
          policyRevision: state.remoteAccess.policyRevision + 1,
          updatedAt: Date.now(),
        },
      };
      return {
        ...state.remoteAccess,
        nodeId: state.nodeId,
        keyEpoch: state.keyEpoch,
        signingFingerprint: state.signingFingerprint,
      };
    }
    if (cmd === "device_issue_enrollment") {
      const id = `denr_new_${seq++}`;
      const createdAt = Date.now();
      const expiresAt = createdAt + 300_000;
      const issued: IssuedEnrollment = {
        enrollmentId: id,
        pairingCode: `nx_pair_code_${seq}`,
        confirmationCode: "P9R-318",
        expiresAt,
        createdAt,
        qrPayload: {
          version: 1,
          nodeId: state.nodeId,
          keyEpoch: state.keyEpoch,
          signingFingerprint: state.signingFingerprint,
          publicKeySpkiB64: state.publicKeySpkiB64,
          enrollmentId: id,
          pairingCode: `nx_pair_code_${seq}`,
          confirmationCode: "P9R-318",
          expiresAt,
          publicUrl: state.remoteAccess.publicUrl,
          nodeSignature: "sig_mock",
        },
      };
      const row: DeviceEnrollment = {
        enrollmentId: id,
        confirmationCode: issued.confirmationCode,
        label: null,
        deviceKind: null,
        authKind: null,
        publicKeyFingerprint: null,
        credentialId: null,
        status: "issued",
        expiresAt,
        createdAt,
        claimedAt: null,
        resolvedAt: null,
        approvedDeviceId: null,
      };
      state = { ...state, enrollments: [row, ...state.enrollments] };
      return issued;
    }
    if (cmd === "device_approve_enrollment") {
      const targetId = String(args?.enrollmentId ?? "");
      const target = state.enrollments.find((e) => e.enrollmentId === targetId);
      const newDevice: OwnerDevice = {
        deviceId: `dev_${targetId}`,
        label: target?.label ?? "Paired Phone",
        deviceKind: target?.deviceKind ?? "phone",
        authKind: target?.authKind ?? "webauthn_es256",
        publicKeySpkiB64: "MFkwNew",
        publicKeyFingerprint: target?.publicKeyFingerprint ?? "fp_new",
        credentialId: target?.credentialId ?? null,
        keyEpoch: state.keyEpoch,
        status: "active",
        scopes: ["read"],
        createdAt: Date.now(),
        approvedAt: Date.now(),
        lastSeenAt: Date.now(),
        revokedAt: null,
        revokedReason: null,
      };
      state = {
        ...state,
        devices: [newDevice, ...state.devices],
        enrollments: state.enrollments.map((e) =>
          e.enrollmentId === targetId
            ? { ...e, status: "approved", approvedDeviceId: newDevice.deviceId }
            : e,
        ),
      };
      return { ok: true, device: newDevice, grants: ["read"] };
    }
    if (cmd === "device_refuse_enrollment") {
      const targetId = String(args?.enrollmentId ?? "");
      state = {
        ...state,
        enrollments: state.enrollments.map((e) =>
          e.enrollmentId === targetId ? { ...e, status: "refused" } : e,
        ),
      };
      return { ok: true, enrollmentId: targetId, status: "refused" };
    }
    if (cmd === "device_update_grants") {
      const deviceId = String(args?.deviceId ?? "");
      const scopes = (args?.scopes as DeviceScope[]) ?? ["read"];
      state = {
        ...state,
        devices: state.devices.map((d) =>
          d.deviceId === deviceId ? { ...d, scopes } : d,
        ),
      };
      return { ok: true, deviceId, scopes };
    }
    if (cmd === "device_revoke") {
      const deviceId = String(args?.deviceId ?? "");
      state = {
        ...state,
        remoteAccess: {
          ...state.remoteAccess,
          policyRevision: state.remoteAccess.policyRevision + 1,
        },
        devices: state.devices.map((d) =>
          d.deviceId === deviceId
            ? {
                ...d,
                status: "revoked",
                revokedAt: Date.now(),
                revokedReason: "operator_revoked",
              }
            : d,
        ),
      };
      return {
        ok: true,
        deviceId,
        status: "revoked",
        revokedSessions: 1,
        policyRevision: state.remoteAccess.policyRevision,
      };
    }
    if (cmd === "links_list") {
      return {
        node: "pop-os",
        ownerName: "Earl",
        links: [
          {
            node: "agent-box",
            direction: "outbound",
            mode: "owner",
            generation: 1,
            status: "connected",
            rosterSynced: true,
            rosterRevision: 3,
            remoteAgentCount: 1,
            createdAt: now - 10_000,
            updatedAt: now - 5_000,
          },
        ],
      };
    }
    if (cmd === "link_invites_list") {
      return { node: "pop-os", invites: [] };
    }
    if (cmd === "loops_list") {
      return { loops: [], candidates: [] };
    }
    if (cmd === "agent_memory_settings_get") {
      return {
        defaults: { memoryHigh: "2G", memoryMax: "3G", harnesses: {} },
        global: { memoryHigh: "2G", memoryMax: "3G" },
        harnesses: {},
        agents: {},
        applyPolicy: "next_natural_restart",
      };
    }
    return {};
  });

  const snapshot = makeSnapshot();
  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn().mockResolvedValue(undefined),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface },
      fail: vi.fn(),
    },
    showFirstBootWizard: () => false,
    dismissFirstBoot: vi.fn(),
    onIdentityChange: () => () => {},
    needsFirstBoot: () => false,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
  } as unknown as NexusUi;

  return {
    ui,
    invoke,
    openSurface,
    markClaimed: (enrollmentId: string, label = "New Pixel Phone") => {
      state = {
        ...state,
        enrollments: state.enrollments.map((e) =>
          e.enrollmentId === enrollmentId
            ? {
                ...e,
                status: "claimed",
                label,
                deviceKind: "phone",
                authKind: "webauthn_es256",
                claimedAt: Date.now(),
              }
            : e,
        ),
      };
    },
  };
}

describe("DevicesRemoteAccessView & PairDeviceModal (T-956, T-957)", () => {
  it("renders all 6 sections, toggles Remote access, and saves carrier/URLs", async () => {
    const { ui, invoke } = createHarness();
    const onOpenPeerLinks = vi.fn();
    render(
      <DevicesRemoteAccessView
        ui={ui}
        onBack={vi.fn()}
        onOpenPeerLinks={onOpenPeerLinks}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "Devices & Remote access" }),
    ).toBeTruthy();
    expect(screen.getByTestId("ra-status-pill").textContent).toContain(
      "Off (default)",
    );
    expect(
      screen.getByTestId("device-stream-pill-dev_iphone").textContent,
    ).toContain("Blocked (Remote access Off)");
    expect(screen.getByTestId("pending-count-pill").textContent).toBe(
      "1 waiting",
    );
    expect(screen.getByTestId("paired-count-pill").textContent).toBe(
      "1 paired",
    );
    expect(screen.getByTestId("revoked-count-pill").textContent).toBe(
      "1 revoked",
    );
    expect(screen.getByText(/Revoked · WS 4403 closed/)).toBeTruthy();
    expect(
      screen.getByText(/Node-to-node agent peer links \(1 machine\)/),
    ).toBeTruthy();

    // Toggle Remote access On.
    fireEvent.click(screen.getByTestId("ra-switch"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enabled: true,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("ra-status-pill").textContent).toContain(
        "On — owner devices allowed",
      );
      expect(
        screen.getByTestId("device-stream-pill-dev_iphone").textContent,
      ).toContain("Live stream");
    });

    // Edit carrier + URLs and Save.
    fireEvent.change(screen.getByLabelText("Carrier"), {
      target: { value: "relay" },
    });
    fireEvent.change(screen.getByLabelText("Public endpoint URL"), {
      target: { value: "https://public.example.ts.net" },
    });
    fireEvent.change(screen.getByLabelText("Relay URL"), {
      target: { value: "wss://relay.example.com" },
    });
    fireEvent.click(screen.getByTestId("ra-save-btn"));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enabled: true,
        carrierMode: "relay",
        publicUrl: "https://public.example.ts.net",
        relayUrl: "wss://relay.example.com",
      });
    });

    // Peer links reference opens PeerLinksView.
    fireEvent.click(screen.getByRole("button", { name: "Open Peer Links" }));
    expect(onOpenPeerLinks).toHaveBeenCalledTimes(1);
  });

  it("handles capability toggles (locked Read + Message/Operate), pending approve/refuse, and device revoke", async () => {
    const { ui, invoke } = createHarness();
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairedCard = await screen.findByTestId("paired-device-dev_iphone");
    const readSwitch = within(pairedCard).getByRole("switch", {
      name: "Read capability locked on for Earl's iPhone",
    }) as HTMLButtonElement;
    expect(readSwitch.disabled).toBe(true);
    expect(readSwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      within(pairedCard).getByText(
        "Permission approvals disabled until T-976 review contract",
      ),
    ).toBeTruthy();

    fireEvent.click(
      within(pairedCard).getByRole("switch", {
        name: "Toggle Message capability for Earl's iPhone",
      }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        deviceId: "dev_iphone",
        scopes: ["read", "message"],
      });
    });

    // Approve pending enrollment inline.
    const pendingCard = screen.getByTestId("pending-claim-denr_waiting");
    fireEvent.click(
      within(pendingCard).getByRole("button", { name: "Approve (Read-only)" }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_approve_enrollment", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enrollmentId: "denr_waiting",
        confirmationCode: "K7M-492",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("paired-count-pill").textContent).toBe(
        "2 paired",
      );
      expect(screen.getByTestId("pending-empty")).toBeTruthy();
    });

    // Revoke device.
    fireEvent.click(within(pairedCard).getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_revoke", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        deviceId: "dev_iphone",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("revoked-count-pill").textContent).toBe(
        "2 revoked",
      );
      expect(screen.getByTestId("revoked-device-dev_iphone")).toBeTruthy();
    });
  });

  it("opens PairDeviceModal guard when Remote access is Off, enables it, shows QR Step 1, and auto-advances to Step 2 on claim", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });

    const { ui, invoke, markClaimed } = createHarness();
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairBtn = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);

    // Guard shown because remoteAccess.enabled === false.
    expect(await screen.findByTestId("pair-modal-guard")).toBeTruthy();
    expect(
      screen.getByText("Turn Remote access On before pairing a device"),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enabled: true,
      });
      expect(invoke).toHaveBeenCalledWith("device_issue_enrollment", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
      });
    });

    // Step 1 rendered with QR SVG, pairing code, copy button, security note, and CLI hint.
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    expect(screen.getByTestId("pair-modal-qr-svg")).toBeTruthy();
    expect(screen.getByTestId("pair-modal-pairing-code").textContent).toContain(
      "nx_pair_code_",
    );
    expect(screen.getByTestId("pair-modal-cli-hint").textContent).toContain(
      "nexus device approve denr_new_1 --code P9R-318",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    });

    // Simulate remote phone claim, then advance poll timer -> automatic Step 2!
    markClaimed("denr_new_1", "Earl's Pixel 9");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();
    const step2 = screen.getByTestId("pair-modal-step2");
    expect(
      screen.getByTestId("pair-modal-confirmation-code").textContent,
    ).toBe("P9R-318");
    expect(within(step2).getByText("Default scope: Read-only")).toBeTruthy();
    expect(within(step2).getByText("Earl's Pixel 9")).toBeTruthy();

    // Approve device in Step 2.
    fireEvent.click(screen.getByTestId("pair-modal-approve"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_approve_enrollment", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enrollmentId: "denr_new_1",
        confirmationCode: "P9R-318",
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
    });
  });

  it("supports refusing in Step 2 and closing modal via Escape", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke, markClaimed } = createHarness({
      remoteAccess: {
        enabled: true,
        carrierMode: "direct",
        publicUrl: "https://nexus.local",
        relayUrl: null,
        policyRevision: 1,
        updatedAt: Date.now(),
      },
    });
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairBtn = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);

    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();

    // Escape closes modal cleanly.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
    });

    // Reopen, claim, and refuse.
    fireEvent.click(pairBtn);
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    markClaimed("denr_new_2", "Unknown Browser");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();

    fireEvent.click(screen.getByTestId("pair-modal-refuse"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_refuse_enrollment", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        enrollmentId: "denr_new_2",
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
    });
  });

  it("wires Devices view across Dashboard, NexusSettingsView, and PeerLinksView", async () => {
    const { ui, openSurface } = createHarness();
    const Dashboard = makeDashboard(ui);

    const view = render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    fireEvent.click(screen.getByTestId("nexus-dashboard-devices-card"));
    expect(openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "devices" },
      { title: "Nexus" },
    );

    view.rerender(
      <Dashboard params={{ view: "devices" }} active updateParams={vi.fn()} />,
    );
    expect(await screen.findByTestId("nexus-devices-view")).toBeTruthy();

    cleanup();
    const onOpenDevices = vi.fn();
    render(
      <PeerLinksView ui={ui} onBack={vi.fn()} onOpenDevices={onOpenDevices} />,
    );
    fireEvent.click(await screen.findByTestId("nexus-links-open-devices"));
    expect(onOpenDevices).toHaveBeenCalledTimes(1);

    cleanup();
    const onSection = vi.fn();
    render(
      <NexusSettingsView
        ui={ui}
        section="devices"
        onSection={onSection}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("nexus-settings-devices")).toBeTruthy();
    expect(screen.getByTestId("nexus-devices-view")).toBeTruthy();
  });
});
