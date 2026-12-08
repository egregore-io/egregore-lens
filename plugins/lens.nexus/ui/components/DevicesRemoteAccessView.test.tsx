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
  DeviceEnrollmentStatus,
  DevicesOverview,
  DeviceScope,
  IssuedEnrollment,
  OwnerDevice,
  RemoteAccessCarrierMode,
} from "../devicesApi";
import { buildQrSvgGeometry } from "../qrSvg";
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
  let failOverviewCount = 0;
  let failApproveError: string | null = null;
  let failRefuseError: string | null = null;

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "devices_overview") {
      if (failOverviewCount > 0) {
        failOverviewCount -= 1;
        throw new Error("Gateway overview unavailable");
      }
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
      if (failApproveError) {
        const message = failApproveError;
        failApproveError = null;
        throw new Error(message);
      }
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
      if (failRefuseError) {
        const message = failRefuseError;
        failRefuseError = null;
        throw new Error(message);
      }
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
    setFailNextOverview: (count = 1) => {
      failOverviewCount = count;
    },
    setFailNextApprove: (message: string | null) => {
      failApproveError = message;
    },
    setFailNextRefuse: (message: string | null) => {
      failRefuseError = message;
    },
    setEnrollmentStatus: (enrollmentId: string, status: DeviceEnrollmentStatus) => {
      state = {
        ...state,
        enrollments: state.enrollments.map((e) =>
          e.enrollmentId === enrollmentId ? { ...e, status } : e,
        ),
      };
    },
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
      ).toContain("Allowed (Remote access On)");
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

  it("handles capability toggles (Read/Message/Operate without forcing Read), pending approve/refuse, and device revoke", async () => {
    const { ui, invoke } = createHarness();
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairedCard = await screen.findByTestId("paired-device-dev_iphone");
    const readSwitch = within(pairedCard).getByRole("switch", {
      name: "Toggle Read capability for Earl's iPhone",
    }) as HTMLButtonElement;
    expect(readSwitch.disabled).toBe(false);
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

  it("preserves existing grants without silently adding Read for a Read-off device", async () => {
    const now = Date.now();
    const { ui, invoke } = createHarness({
      devices: [
        {
          deviceId: "dev_msg_only",
          label: "Message Only Browser",
          deviceKind: "browser",
          authKind: "ed25519",
          publicKeySpkiB64: "MFkwMsg",
          publicKeyFingerprint: "fp_msg",
          credentialId: null,
          keyEpoch: 2,
          status: "active",
          scopes: ["message"],
          createdAt: now - 3600_000,
          approvedAt: now - 3500_000,
          lastSeenAt: null,
          revokedAt: null,
          revokedReason: null,
        },
      ],
    });
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const card = await screen.findByTestId("paired-device-dev_msg_only");
    const readSwitch = within(card).getByRole("switch", {
      name: "Toggle Read capability for Message Only Browser",
    });
    const messageSwitch = within(card).getByRole("switch", {
      name: "Toggle Message capability for Message Only Browser",
    });
    const operateSwitch = within(card).getByRole("switch", {
      name: "Toggle Operate capability for Message Only Browser",
    });

    expect(readSwitch.getAttribute("aria-checked")).toBe("false");
    expect(messageSwitch.getAttribute("aria-checked")).toBe("true");
    expect(operateSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(operateSwitch);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        deviceId: "dev_msg_only",
        scopes: ["message", "operate"],
      });
    });

    await waitFor(() => {
      expect(readSwitch.getAttribute("aria-checked")).toBe("false");
      expect(operateSwitch.getAttribute("aria-checked")).toBe("true");
    });

    // Toggling Read on/off does not clobber existing message/operate grants.
    fireEvent.click(readSwitch);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: "http://127.0.0.1:4551",
        deviceId: "dev_msg_only",
        scopes: ["read", "message", "operate"],
      });
    });
  });

  it("keeps polling claimed enrollments, updates Step 2 on external resolution/expiry, and refreshes on approval/refusal errors", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const {
      ui,
      invoke,
      markClaimed,
      setEnrollmentStatus,
      setFailNextApprove,
      setFailNextRefuse,
    } = createHarness({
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

    // Claimed -> enters Step 2 and continues polling.
    markClaimed("denr_new_1", "Earl's Phone");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();

    const overviewCallsAtClaim = invoke.mock.calls.filter(
      ([cmd]) => cmd === "devices_overview",
    ).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const overviewCallsWhileClaimed = invoke.mock.calls.filter(
      ([cmd]) => cmd === "devices_overview",
    ).length;
    expect(overviewCallsWhileClaimed).toBeGreaterThan(overviewCallsAtClaim);

    // External expiry while Step 2 is open -> immediately transitions out of Step 2 and stops polling.
    setEnrollmentStatus("denr_new_1", "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const terminalExpired = await screen.findByTestId("pair-modal-terminal");
    expect(terminalExpired.textContent).toContain("Expired");
    expect(screen.queryByTestId("pair-modal-approve")).toBeNull();

    const callsAfterExpired = invoke.mock.calls.filter(
      ([cmd]) => cmd === "devices_overview",
    ).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "devices_overview").length,
    ).toBe(callsAfterExpired);

    // Generate new code -> claimed -> external approved transition.
    fireEvent.click(screen.getByRole("button", { name: "Generate new code" }));
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    markClaimed("denr_new_2", "Earl's Tablet");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();

    setEnrollmentStatus("denr_new_2", "approved");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const terminalApproved = await screen.findByTestId("pair-modal-terminal");
    expect(terminalApproved.textContent).toContain("Approved");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
    });

    // Reopen -> claimed -> approval error triggers immediate overview refresh.
    fireEvent.click(pairBtn);
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    markClaimed("denr_new_3", "Earl's Laptop");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();

    setFailNextApprove("Enrollment expired before approval");
    setEnrollmentStatus("denr_new_3", "expired");
    const callsBeforeApproveErr = invoke.mock.calls.filter(
      ([cmd]) => cmd === "devices_overview",
    ).length;
    fireEvent.click(screen.getByTestId("pair-modal-approve"));

    await waitFor(() => {
      expect(
        invoke.mock.calls.filter(([cmd]) => cmd === "devices_overview").length,
      ).toBeGreaterThan(callsBeforeApproveErr);
      expect(screen.getByTestId("pair-modal-terminal").textContent).toContain(
        "Expired",
      );
    });

    // Generate new code -> claimed -> refusal error triggers immediate overview refresh.
    fireEvent.click(screen.getByRole("button", { name: "Generate new code" }));
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    markClaimed("denr_new_4", "Earl's Watch");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();

    setFailNextRefuse("Enrollment already refused");
    setEnrollmentStatus("denr_new_4", "refused");
    const callsBeforeRefuseErr = invoke.mock.calls.filter(
      ([cmd]) => cmd === "devices_overview",
    ).length;
    fireEvent.click(screen.getByTestId("pair-modal-refuse"));

    await waitFor(() => {
      expect(
        invoke.mock.calls.filter(([cmd]) => cmd === "devices_overview").length,
      ).toBeGreaterThan(callsBeforeRefuseErr);
      expect(screen.getByTestId("pair-modal-terminal").textContent).toContain(
        "Refused",
      );
    });
  });

  it("distinguishes failed overview refresh from Remote access Off and retries without re-writing", async () => {
    const { ui, invoke, setFailNextOverview } = createHarness();
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairBtn = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);
    expect(await screen.findByTestId("pair-modal-guard")).toBeTruthy();

    // Enable succeeds, then overview refresh fails.
    setFailNextOverview(1);
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));

    expect(await screen.findByTestId("pair-modal-refresh-error")).toBeTruthy();
    expect(screen.queryByTestId("pair-modal-enable-remote-access")).toBeNull();
    expect(screen.getByTestId("pair-modal-refresh-error").textContent).toContain(
      "Could not refresh device status",
    );
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "remote_access_update").length,
    ).toBe(1);

    // Retry refreshes overview ONLY (never calls remote_access_update a second time) and issues pairing code.
    fireEvent.click(screen.getByTestId("pair-modal-retry-refresh"));
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "remote_access_update").length,
    ).toBe(1);
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "device_issue_enrollment").length,
    ).toBe(1);
  });

  it("encodes navigable /login?mode=device&pair= URL in QR when publicUrl is set and guides manual handoff when unset", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });

    // Case 1: publicUrl configured (with trailing slash normalized).
    const withPublic = createHarness({
      remoteAccess: {
        enabled: true,
        carrierMode: "proxy",
        publicUrl: "https://nexus.agent-box.ts.net/",
        relayUrl: null,
        policyRevision: 2,
        updatedAt: Date.now(),
      },
    });
    render(<DevicesRemoteAccessView ui={withPublic.ui} onBack={vi.fn()} />);

    const pairBtn1 = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn1 as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn1);

    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    const expectedUrl =
      "https://nexus.agent-box.ts.net/login?mode=device&pair=nx_pair_code_2";
    const qrSvg = screen.getByTestId("pair-modal-qr-svg");
    expect(qrSvg.getAttribute("data-qr-value")).toBe(expectedUrl);
    expect(qrSvg.querySelector("path")?.getAttribute("d")).toBe(
      buildQrSvgGeometry(expectedUrl).pathData,
    );

    const link = screen.getByTestId("pair-modal-pairing-url") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(expectedUrl);
    expect(link.textContent).toContain(expectedUrl);
    expect(screen.queryByTestId("pair-modal-no-public-url")).toBeNull();

    fireEvent.click(screen.getByTestId("pair-modal-copy-url"));
    await waitFor(() => {
      expect(screen.getByTestId("pair-modal-copy-url").textContent).toContain(
        "Copied link",
      );
    });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUrl);

    cleanup();

    // Case 2: publicUrl and relayUrl unset -> no raw JSON QR, shows explicit guidance + manual pairing code.
    const withoutPublic = createHarness({
      remoteAccess: {
        enabled: true,
        carrierMode: "direct",
        publicUrl: null,
        relayUrl: null,
        policyRevision: 2,
        updatedAt: Date.now(),
      },
    });
    render(<DevicesRemoteAccessView ui={withoutPublic.ui} onBack={vi.fn()} />);

    const pairBtn2 = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn2 as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn2);

    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    expect(screen.queryByTestId("pair-modal-qr-svg")).toBeNull();
    expect(screen.queryByTestId("pair-modal-pairing-url")).toBeNull();
    expect(screen.getByTestId("pair-modal-no-public-url").textContent).toContain(
      "Public HTTPS URL is not yet configured",
    );
    expect(screen.getByTestId("pair-modal-pairing-code").textContent).toContain(
      "nx_pair_code_",
    );
  });

  it("wires returnFocusTo to the Pair a device trigger with keyboard entry, Tab containment, and Escape restoration", async () => {
    const { ui } = createHarness();
    render(<DevicesRemoteAccessView ui={ui} onBack={vi.fn()} />);

    const pairBtn = (await screen.findByTestId(
      "devices-pair-btn",
    )) as HTMLButtonElement;
    await waitFor(() => expect(pairBtn.disabled).toBe(false));

    pairBtn.focus();
    expect(document.activeElement).toBe(pairBtn);
    fireEvent.click(pairBtn);

    const modal = await screen.findByTestId("pair-device-modal");
    await waitFor(() => {
      expect(modal.contains(document.activeElement)).toBe(true);
    });

    // Tab and Shift+Tab keep focus trapped inside the modal.
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement ?? document, { key: "Tab" });
      expect(modal.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement ?? document, {
        key: "Tab",
        shiftKey: true,
      });
      expect(modal.contains(document.activeElement)).toBe(true);
    }

    // Escape closes modal and restores focus to the trigger button.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
      expect(document.activeElement).toBe(pairBtn);
    });
  });
});
