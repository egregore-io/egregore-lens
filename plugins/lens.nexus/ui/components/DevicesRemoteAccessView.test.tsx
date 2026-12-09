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
  RemoteAccessPolicy,
  TunnelConnectionState,
} from "../devicesApi";
import { formatDeviceError, pairingSupported } from "../devicesApi";
import { buildQrSvgGeometry } from "../qrSvg";
import { DevicesRemoteAccessView } from "./DevicesRemoteAccessView";
import { makeDashboard } from "./Dashboard";
import { NexusSettingsView } from "./NexusSettingsView";
import { PeerLinksView } from "./PeerLinksView";

const GATEWAY = "http://127.0.0.1:4551";
const NODE_ID = "7c45f2b5-aafc-52cd-a731-83d661ea3806";
const FINGERPRINT =
  "d4b8a1c2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d689af";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeSnapshot(gatewayUrl = GATEWAY): NexusSnapshot {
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

type HarnessOptions = {
  remoteAccess?: Partial<RemoteAccessPolicy>;
  devices?: OwnerDevice[];
  enrollments?: DeviceEnrollment[];
  tunnelState?: TunnelConnectionState;
  tunnelError?: string | null;
  defaultRelayUrl?: string | null;
  /** Pairing capability on remoteAccess; "missing" omits it (Gateway 26f55a9a). Default: supported. */
  pairingCapability?:
    | { sharedPasskeyDomain: string | null; relayBlind: boolean; ready: boolean }
    | "missing";
  /** Overrides qrPayload.publicUrl on issued enrollments. */
  qrPublicUrl?: string | null;
  /** What the fake Gateway returns as effectivePublicUrl for the relay (opaque to Lens). */
  relayPublicUrl?: string | null;
  localNode?: string | null;
  ownerEnrolled?: boolean;
};

function activeDevice(overrides: Partial<OwnerDevice> = {}): OwnerDevice {
  const now = Date.now();
  return {
    deviceId: "dev_iphone",
    label: "Owner's iPhone",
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
    lastSeenAt: now - 240_000,
    revokedAt: null,
    revokedReason: null,
    ...overrides,
  };
}

function createHarness(options: HarnessOptions = {}) {
  const now = Date.now();
  let tunnelState: TunnelConnectionState = options.tunnelState ?? "connected";
  let relayPublicUrl = options.relayPublicUrl;
  let tunnelError: string | null = options.tunnelError ?? null;
  const defaultRelayUrl =
    options.defaultRelayUrl === undefined ? null : options.defaultRelayUrl;

  let policy = {
    enabled: false,
    carrierMode: "direct" as RemoteAccessCarrierMode,
    publicUrl: null as string | null,
    relayUrl: null as string | null,
    policyRevision: 1,
    updatedAt: now - 60_000,
    ...options.remoteAccess,
  };

  const derived = () => {
    const relayActive = policy.enabled && policy.carrierMode === "relay";
    // The Gateway decides the public address; Lens never derives one from a host.
    const relayPublic =
      relayPublicUrl === undefined ? policy.relayUrl ?? defaultRelayUrl : relayPublicUrl;
    const effectivePublicUrl = !policy.enabled
      ? null
      : policy.publicUrl ?? (relayActive ? relayPublic : null);
    const capability =
      options.pairingCapability === undefined
        ? { sharedPasskeyDomain: "node.egregorelabs.io", relayBlind: true, ready: true }
        : options.pairingCapability;
    return {
      ...policy,
      ...(capability === "missing" ? {} : { pairing: capability }),
      defaultRelayUrl,
      effectivePublicUrl,
      tunnelStatus: {
        state: relayActive ? tunnelState : ("disabled" as TunnelConnectionState),
        publicUrl: relayActive && tunnelState === "connected" ? relayPublic : null,
        relayUrl: relayActive ? policy.relayUrl : null,
        lastError: relayActive ? tunnelError : null,
        connectedAt: relayActive && tunnelState === "connected" ? "2026-12-09T00:00:00Z" : null,
      },
    };
  };

  let devices: OwnerDevice[] = options.devices ?? [
    activeDevice(),
    activeDevice({
      deviceId: "dev_pixel_revoked",
      label: "Old Pixel",
      status: "revoked",
      revokedAt: now - 3 * 86_400_000,
      revokedReason: "operator_revoked",
    }),
  ];
  let enrollments: DeviceEnrollment[] = options.enrollments ?? [];

  const overview = (): DevicesOverview =>
    structuredClone({
      nodeId: NODE_ID,
      keyEpoch: 2,
      signingFingerprint: FINGERPRINT,
      publicKeySpkiB64: "MCowBQYDK2VwAyEA",
      remoteAccess: derived(),
      devices,
      enrollments,
    }) as DevicesOverview;

  let seq = 1;
  const failNext = new Map<string, string[]>();
  const pushFail = (cmd: string, message: string, times = 1) => {
    const queue = failNext.get(cmd) ?? [];
    for (let i = 0; i < times; i += 1) queue.push(message);
    failNext.set(cmd, queue);
  };

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const queued = failNext.get(cmd);
    if (queued && queued.length > 0) {
      const message = queued.shift()!;
      throw new Error(message);
    }
    if (cmd === "devices_overview") return overview();
    if (cmd === "owner_auth_state") {
      return {
        ownerEnrolled: options.ownerEnrolled ?? true,
        ownerName: "Owner",
        webAuthnRpId: policy.publicUrl ? new URL(policy.publicUrl).hostname : null,
        remoteAccessEnabled: policy.enabled,
        directLoopback: true,
        principalType: "human",
        nodeId: NODE_ID,
        keyEpoch: 2,
        localOperatorName: "Owner",
      };
    }
    if (cmd === "remote_access_get") {
      return { ...derived(), nodeId: NODE_ID, keyEpoch: 2, signingFingerprint: FINGERPRINT };
    }
    if (cmd === "remote_access_update") {
      policy = {
        ...policy,
        enabled: Boolean(args?.enabled),
        carrierMode:
          (args?.carrierMode as RemoteAccessCarrierMode | undefined) ?? policy.carrierMode,
        publicUrl:
          "publicUrl" in (args ?? {})
            ? ((args?.publicUrl as string | null) ?? null)
            : policy.publicUrl,
        relayUrl:
          "relayUrl" in (args ?? {})
            ? ((args?.relayUrl as string | null) ?? null)
            : policy.relayUrl,
        policyRevision: policy.policyRevision + 1,
        updatedAt: Date.now(),
      };
      return { ...derived(), nodeId: NODE_ID, keyEpoch: 2, signingFingerprint: FINGERPRINT };
    }
    if (cmd === "device_issue_enrollment") {
      const id = `denr_new_${seq++}`;
      const createdAt = Date.now();
      const expiresAt = createdAt + 300_000;
      const issued: IssuedEnrollment = {
        enrollmentId: id,
        pairingCode: `K7QP-2MX${seq}`,
        confirmationCode: "482 913",
        expiresAt,
        createdAt,
        qrPayload: {
          version: 1,
          nodeId: NODE_ID,
          keyEpoch: 2,
          signingFingerprint: FINGERPRINT,
          publicKeySpkiB64: "MCowBQYDK2VwAyEA",
          enrollmentId: id,
          pairingCode: `K7QP-2MX${seq}`,
          confirmationCode: "482 913",
          expiresAt,
          publicUrl:
            options.qrPublicUrl === undefined ? derived().effectivePublicUrl : options.qrPublicUrl,
          nodeSignature: "sig_mock",
        },
      };
      enrollments = [
        {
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
        },
        ...enrollments,
      ];
      return issued;
    }
    if (cmd === "device_approve_enrollment") {
      const targetId = String(args?.enrollmentId ?? "");
      const target = enrollments.find((e) => e.enrollmentId === targetId);
      const newDevice = activeDevice({
        deviceId: `dev_${targetId}`,
        label: target?.label ?? "Paired Phone",
        scopes: ["read"],
        lastSeenAt: Date.now(),
      });
      devices = [newDevice, ...devices];
      enrollments = enrollments.map((e) =>
        e.enrollmentId === targetId
          ? { ...e, status: "approved", approvedDeviceId: newDevice.deviceId }
          : e,
      );
      return { ok: true, device: newDevice, grants: ["read"] };
    }
    if (cmd === "device_refuse_enrollment") {
      const targetId = String(args?.enrollmentId ?? "");
      enrollments = enrollments.map((e) =>
        e.enrollmentId === targetId ? { ...e, status: "refused" } : e,
      );
      return { ok: true, enrollmentId: targetId, status: "refused" };
    }
    if (cmd === "device_update_grants") {
      const deviceId = String(args?.deviceId ?? "");
      const scopes = (args?.scopes as DeviceScope[]) ?? ["read"];
      devices = devices.map((d) => (d.deviceId === deviceId ? { ...d, scopes } : d));
      return { ok: true, deviceId, scopes };
    }
    if (cmd === "device_revoke") {
      const deviceId = String(args?.deviceId ?? "");
      devices = devices.map((d) =>
        d.deviceId === deviceId
          ? { ...d, status: "revoked", revokedAt: Date.now(), revokedReason: "operator_revoked" }
          : d,
      );
      return { ok: true, deviceId, status: "revoked", revokedSessions: 1, policyRevision: 2 };
    }
    if (cmd === "links_list") {
      return {
        node: options.localNode === undefined ? "pop-os" : options.localNode,
        ownerName: "Owner",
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
      return { node: options.localNode === undefined ? "pop-os" : options.localNode, invites: [] };
    }
    if (cmd === "loops_list") return { loops: [], candidates: [] };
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
    pushFail,
    setRelayAddress: (url: string | null) => {
      relayPublicUrl = url;
    },
    setTunnel: (state: TunnelConnectionState, error: string | null = null) => {
      tunnelState = state;
      tunnelError = error;
    },
    setEnrollmentStatus: (enrollmentId: string, status: DeviceEnrollmentStatus) => {
      enrollments = enrollments.map((e) =>
        e.enrollmentId === enrollmentId ? { ...e, status } : e,
      );
    },
    markClaimed: (enrollmentId: string, label = "iPhone 15") => {
      enrollments = enrollments.map((e) =>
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
      );
    },
  };
}

function callsOf(invoke: ReturnType<typeof vi.fn>, cmd: string) {
  return invoke.mock.calls.filter(([name]) => name === cmd);
}

async function renderView(harness: ReturnType<typeof createHarness>, extra: { onOpenPeerLinks?: () => void } = {}) {
  render(
    <DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} onOpenPeerLinks={extra.onOpenPeerLinks} />,
  );
  const card = await screen.findByTestId("devices-machine-card");
  await waitFor(() => expect(within(card).getByRole("switch", { name: "Remote access" })).toBeTruthy());
  return card;
}

async function openPair() {
  const pairBtn = await screen.findByTestId("devices-pair-btn");
  await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(pairBtn);
  return pairBtn as HTMLButtonElement;
}

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
}

describe("Devices & remote access page", () => {
  it("shows this machine by hostname, keeps node details behind the info mark, and has no ticket numbers", async () => {
    const harness = createHarness();
    const card = await renderView(harness);

    expect(screen.getByRole("heading", { name: "Devices & remote access" })).toBeTruthy();
    expect(within(card).getByTestId("devices-machine-name").textContent).toContain("pop-os");
    expect(within(card).getByText("This machine")).toBeTruthy();
    expect(within(card).getByText("Only reachable from this machine")).toBeTruthy();

    // Internals stay out of sight until the info mark is used.
    expect(screen.queryByText(NODE_ID)).toBeNull();
    expect(screen.queryByText(FINGERPRINT)).toBeNull();
    fireEvent.focus(within(card).getByRole("button", { name: "About this machine" }));
    expect((await screen.findAllByText(NODE_ID)).length).toBeGreaterThan(0);

    const switchEl = within(card).getByRole("switch", { name: "Remote access" });
    expect(switchEl.getAttribute("aria-checked")).toBe("false");

    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/\bT-\d+/);
    expect(text).not.toMatch(/4403/);
    expect(text).not.toMatch(/WS\/SSE/);
  });

  it("falls back to a plain machine label when the hostname is not known", async () => {
    const harness = createHarness({ localNode: null });
    const card = await renderView(harness);
    expect(within(card).getByTestId("devices-machine-name").textContent).toContain("This computer");
    expect(within(card).getByTestId("devices-machine-name").textContent).not.toContain(NODE_ID);
  });

  it("defaults to None (no relay) when relayUrl and defaultRelayUrl are unset, and shows explicit Self-hosted relay", async () => {
    // defaultRelayUrl used when explicitly supplied by Gateway.
    let harness = createHarness({
      defaultRelayUrl: "https://relay.default.example",
      remoteAccess: { carrierMode: "relay", relayUrl: "https://relay.default.example" },
    });
    let card = await renderView(harness);
    expect(within(card).getByTestId("devices-machine-reach").textContent).toContain(
      "relay.default.example",
    );
    fireEvent.click(within(card).getByRole("button", { name: "Change" }));
    expect((within(card).getByRole("radio", { name: /Self-hosted relay/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(card).getByLabelText("Relay address") as HTMLInputElement).value).toBe(
      "https://relay.default.example",
    );
    cleanup();

    // Neither set: defaults to None / No relay, never prefilling node.egregorelabs.io.
    harness = createHarness({ defaultRelayUrl: null, remoteAccess: { carrierMode: "none" } });
    card = await renderView(harness);
    expect(within(card).getByTestId("devices-machine-reach").textContent).toContain("No relay");
    expect(within(card).getByTestId("devices-machine-reach").textContent).not.toContain(
      "node.egregorelabs.io",
    );
    fireEvent.click(within(card).getByRole("button", { name: "Change" }));
    expect((within(card).getByRole("radio", { name: /^None$/ }) as HTMLInputElement).checked).toBe(true);
    expect(within(card).queryByLabelText("Relay address")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: false,
        carrierMode: "direct",
        publicUrl: null,
        relayUrl: null,
      });
    });
    await waitFor(() => expect(within(card).queryByTestId("devices-reach-panel")).toBeNull());
  });

  it("offers None, Egregore relay, Self-hosted relay, Tunnel and Your own domain with field checks", async () => {
    const harness = createHarness();
    const card = await renderView(harness);
    fireEvent.click(within(card).getByRole("button", { name: "Change" }));

    const radios = within(card).getAllByRole("radio").map((el) => el.getAttribute("aria-label") ?? el.closest("label")?.textContent ?? "");
    expect(radios.join("|")).toMatch(/None/);
    expect(radios.join("|")).toMatch(/Egregore relay/);
    expect(radios.join("|")).toMatch(/Self-hosted relay/);
    expect(radios.join("|")).toMatch(/Tunnel/);
    expect(radios.join("|")).toMatch(/Your own domain/);

    // Only Self-hosted relay, Tunnel and Your own domain show an address field.
    expect(within(card).queryByLabelText("Relay address")).toBeNull();
    expect(within(card).queryByLabelText("Public address")).toBeNull();

    fireEvent.click(within(card).getByRole("radio", { name: /Tunnel/ }));
    expect(within(card).queryByLabelText("Relay address")).toBeNull();
    const publicInput = within(card).getByLabelText("Public address");
    fireEvent.change(publicInput, { target: { value: "nexus.peer.example.invalid" } });
    expect(within(card).getByTestId("reach-field-error").textContent).toBe(
      "Start the address with https://",
    );
    expect((within(card).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(publicInput, { target: { value: "https://nexus.peer.example.invalid" } });
    expect(within(card).queryByTestId("reach-field-error")).toBeNull();

    harness.pushFail(
      "remote_access_update",
      "Error invoking remote method 'plugin': PluginCommandError: [invalid_remote_access_url] publicUrl cannot contain embedded credentials",
    );
    fireEvent.click(within(card).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: false,
        carrierMode: "proxy",
        publicUrl: "https://nexus.peer.example.invalid",
      });
    });
    const fieldError = await within(card).findByTestId("reach-field-error");
    expect(fieldError.textContent).toBe("Leave the user name and password out of the address.");
    expect(document.body.textContent).not.toContain("[invalid_remote_access_url]");
    expect(screen.queryByTestId("devices-error")).toBeNull();

    // Own domain maps to the direct carrier.
    fireEvent.click(within(card).getByRole("radio", { name: /Your own domain/ }));
    fireEvent.change(within(card).getByLabelText("Public address"), {
      target: { value: "https://nexus.example.com" },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: false,
        carrierMode: "direct",
        publicUrl: "https://nexus.example.com",
      });
    });
  });

  it("says Reachable at from effectivePublicUrl or publicUrl, and Connected only when the tunnel is connected", async () => {
    // Connected relay.
    let harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "connected",
    });
    let card = await renderView(harness);
    expect(within(card).getByText(/Reachable at/).textContent).toContain(
      "https://node.egregorelabs.io",
    );
    expect(within(card).getByTestId("devices-tunnel-state").textContent).toBe("Connected");
    cleanup();

    // Connecting: no Connected.
    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "connecting",
    });
    card = await renderView(harness);
    expect(within(card).getByTestId("devices-tunnel-state").textContent).toBe("Connecting…");
    expect(within(card).queryByText("Connected")).toBeNull();
    cleanup();

    // Error: plain words with the last error, no Connected.
    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "error",
      tunnelError: "getaddrinfo ENOTFOUND node.egregorelabs.io",
    });
    card = await renderView(harness);
    expect(within(card).getByTestId("devices-tunnel-state").textContent).toBe("Not connected");
    expect(within(card).getByTestId("devices-tunnel-error").textContent).toContain(
      "Couldn't reach the relay",
    );
    expect(within(card).getByTestId("devices-tunnel-error").textContent).toContain(
      "getaddrinfo ENOTFOUND node.egregorelabs.io",
    );
    expect(within(card).queryByText("Connected")).toBeNull();
    cleanup();

    // Tunnel carrier: publicUrl used, no tunnel tag at all.
    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "proxy", publicUrl: "https://nexus.peer.example.invalid" },
    });
    card = await renderView(harness);
    expect(within(card).getByText(/Reachable at/).textContent).toContain(
      "https://nexus.peer.example.invalid",
    );
    expect(within(card).queryByTestId("devices-tunnel-state")).toBeNull();
  });

  it("shows effectivePublicUrl exactly as returned and never makes up a per-machine host", async () => {
    const opaque = "https://reach.example.test/p/Zx9";
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      relayPublicUrl: opaque,
    });
    const card = await renderView(harness);
    expect(within(card).getByText(/Reachable at/).textContent).toBe(`Reachable at ${opaque}`);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/pop-os\./);
    expect(text).not.toMatch(/7c45f2b5[.-]/);
    expect(text).not.toMatch(/[a-z0-9-]+\.node\.egregorelabs\.io/);

    await openPair();
    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(within(scanStep).getByTestId("pair-modal-qr-svg").getAttribute("data-qr-value")).toBe(
      `${opaque}/login?mode=device&pair=K7QP-2MX2`,
    );
  });

  it("turns remote access on from the switch in local direct mode (no relay), and shows a switch failure next to the switch", async () => {
    const harness = createHarness({ remoteAccess: { carrierMode: "none" } });
    const card = await renderView(harness);
    const switchEl = within(card).getByRole("switch", { name: "Remote access" });

    harness.pushFail(
      "remote_access_update",
      "PluginCommandError: [device_authority_sync_failed] daemon device authority sync failed",
    );
    fireEvent.click(switchEl);
    const switchError = await within(card).findByTestId("ra-switch-error");
    expect(switchError.getAttribute("role")).toBe("alert");
    expect(switchError.textContent).not.toMatch(/\[[a-z_]+\]/);
    expect(switchError.textContent).toContain("Nexus didn't confirm the change");
    expect(screen.queryByTestId("devices-error")).toBeNull();

    fireEvent.click(switchEl);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenLastCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "direct",
        relayUrl: null,
      });
    });
    await waitFor(() => expect(switchEl.getAttribute("aria-checked")).toBe("true"));
    expect(within(card).queryByTestId("ra-switch-error")).toBeNull();
  });

  it("lists your devices with See and Message only (no Operate, no Rename) and removes through the menu", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness);

    const row = await screen.findByTestId("paired-device-dev_iphone");
    expect(within(row).getByText("Owner's iPhone")).toBeTruthy();
    expect(within(row).getByText(/Phone · active 4m ago/)).toBeTruthy();
    const see = within(row).getByRole("button", { name: "See agents" });
    const message = within(row).getByRole("button", { name: "Message agents" });
    expect(see.getAttribute("aria-pressed")).toBe("true");
    expect(message.getAttribute("aria-pressed")).toBe("false");
    expect(within(row).queryByRole("button", { name: /Operate/ })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Operate/);
    expect(within(row).queryByRole("button", { name: /Revoke/ })).toBeNull();

    fireEvent.click(message);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_iphone",
        scopes: ["read", "message"],
      });
    });
    await waitFor(() => expect(message.getAttribute("aria-pressed")).toBe("true"));

    openMenu(within(row).getByRole("button", { name: "More for Owner's iPhone" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText(/Rename/)).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Remove this device/ }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_revoke", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_iphone",
      });
    });

    // Removed devices fold into a closed "Removed" group.
    const fold = await screen.findByTestId("devices-removed");
    await waitFor(() => {
      expect(within(fold).getByText("Removed").closest("summary")?.textContent).toContain("2");
    });
    expect((fold as HTMLDetailsElement).open).toBe(false);
    expect(within(fold).getByTestId("revoked-device-dev_iphone")).toBeTruthy();
  });

  it("keeps grants it does not show (Operate) and never adds See on its own", async () => {
    const harness = createHarness({
      devices: [
        activeDevice({ deviceId: "dev_msg", label: "Message Only Browser", deviceKind: "browser", scopes: ["message", "operate"] }),
      ],
    });
    await renderView(harness);
    const row = await screen.findByTestId("paired-device-dev_msg");
    const see = within(row).getByRole("button", { name: "See agents" });
    const message = within(row).getByRole("button", { name: "Message agents" });
    expect(see.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(message);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_msg",
        scopes: ["operate"],
      });
    });
    await waitFor(() => expect(message.getAttribute("aria-pressed")).toBe("false"));
    fireEvent.click(see);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_msg",
        scopes: ["read", "operate"],
      });
    });
  });

  it("shows a device action failure on that device's row in plain words", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness);
    const row = await screen.findByTestId("paired-device-dev_iphone");

    harness.pushFail("device_update_grants", "PluginCommandError: [device_revoked] cannot update grants on a revoked device");
    fireEvent.click(within(row).getByRole("button", { name: "Message agents" }));
    const rowError = await within(row).findByTestId("device-error-dev_iphone");
    expect(rowError.textContent).toBe("This device was already removed.");

    harness.pushFail("device_revoke", "PluginCommandError: [device_not_found] device not found");
    openMenu(within(row).getByRole("button", { name: "More for Owner's iPhone" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Remove this device/ }));
    await waitFor(() => {
      expect(within(row).getByTestId("device-error-dev_iphone").textContent).toBe(
        "This device is no longer known to Nexus.",
      );
    });
    expect(screen.queryByTestId("devices-error")).toBeNull();
  });

  it("shows waiting devices with the match code, Approve and Refuse, and errors next to the request", async () => {
    const now = Date.now();
    const harness = createHarness({
      remoteAccess: { enabled: true },
      enrollments: [
        {
          enrollmentId: "denr_waiting",
          confirmationCode: "482 913",
          label: "iPhone 15",
          deviceKind: "phone",
          authKind: "webauthn_es256",
          publicKeyFingerprint: "fp",
          credentialId: "cred",
          status: "claimed",
          expiresAt: now + 300_000,
          createdAt: now - 90_000,
          claimedAt: now - 60_000,
          resolvedAt: null,
          approvedDeviceId: null,
        },
      ],
    });
    await renderView(harness);
    const claim = await screen.findByTestId("pending-claim-denr_waiting");
    expect(within(claim).getByText("iPhone 15")).toBeTruthy();
    expect(within(claim).getByText("482 913")).toBeTruthy();
    expect(within(claim).getByText(/Asked 1m ago/)).toBeTruthy();

    harness.pushFail(
      "device_approve_enrollment",
      "PluginCommandError: [confirmation_code_mismatch] confirmation code does not match",
    );
    fireEvent.click(within(claim).getByRole("button", { name: "Approve" }));
    const claimError = await within(claim).findByTestId("pending-error-denr_waiting");
    expect(claimError.textContent).toBe("The codes don't match. Don't approve this device.");

    fireEvent.click(within(claim).getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(callsOf(harness.invoke, "device_approve_enrollment").at(-1)?.[1]).toEqual({
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_waiting",
        confirmationCode: "482 913",
      });
    });
    await waitFor(() => expect(screen.queryByTestId("pending-claim-denr_waiting")).toBeNull());
    expect(await screen.findByTestId("paired-device-dev_denr_waiting")).toBeTruthy();
  });

  it("shows an empty Your devices card with Pair when there are no devices", async () => {
    const harness = createHarness({ devices: [] });
    await renderView(harness);
    const empty = await screen.findByTestId("devices-empty");
    expect(within(empty).getByText("No devices yet")).toBeTruthy();
    expect(within(empty).getByRole("button", { name: "Pair a device" })).toBeTruthy();
  });

  it("shows agent links in one row and opens them", async () => {
    const harness = createHarness();
    const onOpenPeerLinks = vi.fn();
    await renderView(harness, { onOpenPeerLinks });
    const row = await screen.findByTestId("devices-links-row");
    await waitFor(() => expect(within(row).getByText("1 connected")).toBeTruthy());
    fireEvent.click(within(row).getByRole("button", { name: "Open agent links" }));
    expect(onOpenPeerLinks).toHaveBeenCalledTimes(1);
  });

  it("shows a failed load in place of the machine card, and a failed refresh next to Refresh", async () => {
    const harness = createHarness();
    harness.pushFail("devices_overview", "PluginCommandError: [forbidden] owner device management requires a local human admin");
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);
    const loadError = await screen.findByTestId("devices-load-error");
    expect(loadError.textContent).toContain("Lens isn't allowed to manage devices on this Gateway.");
    expect(loadError.textContent).not.toContain("[forbidden]");
    fireEvent.click(within(loadError).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("devices-machine-card")).toBeTruthy();

    harness.pushFail("devices_overview", "Gateway overview unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const refreshError = await screen.findByTestId("devices-refresh-error");
    expect(refreshError.textContent).toContain("Couldn't refresh");
    expect(refreshError.textContent).toContain("Gateway overview unavailable");
  });
});

describe("Pair a device window", () => {
  it("turns remote access on in place for opted-in relay, then shows the code, then approves with the chosen access", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    const harness = createHarness({
      remoteAccess: { enabled: false, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();

    const guard = await screen.findByTestId("pair-modal-guard");
    expect(guard.textContent).toContain("Remote access is off on pop-os");
    expect(guard.textContent).toContain("node.egregorelabs.io");
    expect(screen.queryByText("Remote access required")).toBeNull();

    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
      });
      expect(harness.invoke).toHaveBeenCalledWith("device_issue_enrollment", {
        expectedGatewayUrl: GATEWAY,
      });
    });
    const updateIdx = harness.invoke.mock.calls.findIndex(([c]) => c === "remote_access_update");
    const issueIdx = harness.invoke.mock.calls.findIndex(([c]) => c === "device_issue_enrollment");
    expect(updateIdx).toBeLessThan(issueIdx);

    const scanStep = await screen.findByTestId("pair-modal-step1");
    const expectedUrl = "https://node.egregorelabs.io/login?mode=device&pair=K7QP-2MX2";
    const qr = within(scanStep).getByTestId("pair-modal-qr-svg");
    expect(qr.getAttribute("data-qr-value")).toBe(expectedUrl);
    expect(qr.querySelector("path")?.getAttribute("d")).toBe(buildQrSvgGeometry(expectedUrl).pathData);
    expect(within(scanStep).getByTestId("pair-modal-pairing-code").textContent).toBe("K7QP-2MX2");
    expect(within(scanStep).getByTestId("pair-modal-countdown").textContent).toMatch(/^[45]:\d\d$/);
    fireEvent.click(within(scanStep).getByTestId("pair-modal-copy-url"));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUrl));
    expect(screen.getByText("Waiting for your device…")).toBeTruthy();

    harness.markClaimed("denr_new_1", "iPhone 15");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const reviewStep = await screen.findByTestId("pair-modal-step2");
    expect(within(reviewStep).getByText("iPhone 15")).toBeTruthy();
    expect(within(reviewStep).getByTestId("pair-modal-confirmation-code").textContent).toBe("482 913");
    const see = within(reviewStep).getByRole("button", { name: "See" });
    const message = within(reviewStep).getByRole("button", { name: "Message" });
    expect(see.getAttribute("aria-pressed")).toBe("true");
    expect(message.getAttribute("aria-pressed")).toBe("false");
    expect(within(reviewStep).queryByRole("button", { name: "Operate" })).toBeNull();
    fireEvent.click(message);

    fireEvent.click(screen.getByTestId("pair-modal-approve"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_approve_enrollment", {
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_new_1",
        confirmationCode: "482 913",
      });
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_denr_new_1",
        scopes: ["read", "message"],
      });
    });
    const done = await screen.findByTestId("pair-modal-done");
    expect(done.textContent).toContain("iPhone 15 is one of your devices");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());
  });

  it("keeps a configured tunnel when turning remote access on for pairing", async () => {
    const harness = createHarness({
      remoteAccess: { carrierMode: "proxy", publicUrl: "https://nexus.peer.example.invalid" },
    });
    await renderView(harness);
    await openPair();
    const guard = await screen.findByTestId("pair-modal-guard");
    expect(guard.textContent).toContain("nexus.peer.example.invalid");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
      });
    });
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
  });

  it("shows each failure in the window in plain words: turning on, issuing the code, refreshing, approving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = createHarness({
      remoteAccess: { carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");

    // 1. PUT fails: stays on step 0 with a visible error.
    harness.pushFail("remote_access_update", "PluginCommandError: [forbidden] owner device management requires a local human admin");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    let modalError = await screen.findByTestId("pair-modal-error");
    expect(modalError.getAttribute("role")).toBe("alert");
    expect(modalError.textContent).toContain("Couldn't turn on remote access");
    expect(modalError.textContent).toContain("Lens isn't allowed to manage devices on this Gateway.");
    expect(screen.getByTestId("pair-modal-guard")).toBeTruthy();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);

    // 2. Enrollment fails after remote access is on: visible, with Try again.
    harness.pushFail("device_issue_enrollment", "PluginCommandError: [remote_access_disabled] remote access is disabled");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    modalError = await screen.findByTestId("pair-modal-error");
    await waitFor(() => expect(screen.getByTestId("pair-modal-error").textContent).toContain("Couldn't get a pairing code"));
    expect(screen.getByTestId("pair-modal-error").textContent).toContain("Remote access is off.");
    expect(document.body.textContent).not.toMatch(/\[[a-z_]+\]/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    expect(screen.queryByTestId("pair-modal-error")).toBeNull();

    // 3. Polling refresh fails: visible in the window, not mistaken for a vanished request.
    harness.pushFail("devices_overview", "Gateway overview unavailable");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await waitFor(() => {
      expect(screen.getByTestId("pair-modal-error").textContent).toContain("Couldn't check for your device");
    });
    expect(screen.queryByTestId("pair-modal-terminal")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await waitFor(() => expect(screen.queryByTestId("pair-modal-error")).toBeNull());

    // 4. Approval fails: visible in the window.
    harness.markClaimed("denr_new_1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await screen.findByTestId("pair-modal-step2");
    harness.pushFail("device_approve_enrollment", "PluginCommandError: [confirmation_code_mismatch] confirmation code does not match");
    fireEvent.click(screen.getByTestId("pair-modal-approve"));
    await waitFor(() => {
      expect(screen.getByTestId("pair-modal-error").textContent).toBe(
        "The codes don't match. Don't approve this device.",
      );
    });
    expect(screen.getByTestId("pair-modal-step2")).toBeTruthy();
  });

  it("shows a grants failure after approval on the Done step instead of hiding it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-step1");
    harness.markClaimed("denr_new_1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const reviewStep = await screen.findByTestId("pair-modal-step2");
    fireEvent.click(within(reviewStep).getByRole("button", { name: "Message" }));
    harness.pushFail("device_update_grants", "Gateway overview unavailable");
    fireEvent.click(screen.getByTestId("pair-modal-approve"));
    const done = await screen.findByTestId("pair-modal-done");
    expect(done.textContent).toContain("iPhone 15 is one of your devices");
    expect(screen.getByTestId("pair-modal-error").textContent).toContain(
      "Couldn't give it Message access",
    );
  });

  it("after a failed refresh following turn-on, retries the refresh only and never writes remote access twice", async () => {
    const harness = createHarness({
      remoteAccess: { carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");

    harness.pushFail("devices_overview", "Gateway overview unavailable");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    const refreshError = await screen.findByTestId("pair-modal-refresh-error");
    expect(refreshError.textContent).toContain("Couldn't refresh");
    expect(screen.queryByTestId("pair-modal-enable-remote-access")).toBeNull();
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("pair-modal-retry-refresh"));
    expect(await screen.findByTestId("pair-modal-step1")).toBeTruthy();
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1);
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(1);
  });

  it("follows the request to expired, approved elsewhere and refused, and stops polling once it ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-step1");

    harness.markClaimed("denr_new_1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await screen.findByTestId("pair-modal-step2");
    const atClaim = callsOf(harness.invoke, "devices_overview").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(callsOf(harness.invoke, "devices_overview").length).toBeGreaterThan(atClaim);

    harness.setEnrollmentStatus("denr_new_1", "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect((await screen.findByTestId("pair-modal-terminal")).textContent).toContain("The code expired");
    expect(screen.queryByTestId("pair-modal-approve")).toBeNull();
    const afterEnd = callsOf(harness.invoke, "devices_overview").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(callsOf(harness.invoke, "devices_overview").length).toBe(afterEnd);

    fireEvent.click(screen.getByRole("button", { name: "Start again" }));
    await screen.findByTestId("pair-modal-step1");
    harness.markClaimed("denr_new_2", "iPad");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await screen.findByTestId("pair-modal-step2");
    harness.setEnrollmentStatus("denr_new_2", "approved");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect((await screen.findByTestId("pair-modal-done")).textContent).toContain("iPad is one of your devices");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());

    await openPair();
    await screen.findByTestId("pair-modal-step1");
    harness.markClaimed("denr_new_3", "Watch");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await screen.findByTestId("pair-modal-step2");
    fireEvent.click(screen.getByTestId("pair-modal-refuse"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_refuse_enrollment", {
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_new_3",
      });
    });
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());
  });

  it("live state (on, opted-in relay with no address yet): Pair shows its opening step, not an enrollment, and the relay action PUTs before enrolling", async () => {
    const assigned = "https://relay-assigned.example.test/p/q1";
    const harness = createHarness({
      devices: [],
      relayPublicUrl: null,
      tunnelState: "error",
      remoteAccess: { enabled: true, carrierMode: "relay", publicUrl: null, relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();

    const guard = await screen.findByTestId("pair-modal-guard");
    expect(guard.textContent).toContain("Phones can't reach pop-os yet");
    expect(guard.textContent).toContain("node.egregorelabs.io");
    await act(async () => {
      await Promise.resolve();
    });
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
    expect(screen.queryByTestId("pair-modal-step1")).toBeNull();
    expect(screen.queryByTestId("pair-modal-no-public-url")).toBeNull();

    const action = screen.getByTestId("pair-modal-enable-remote-access");
    expect(action.textContent).toContain("Use the relay");
    harness.setRelayAddress(assigned);
    harness.setTunnel("connected");
    fireEvent.click(action);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
      });
      expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(1);
    });
    const putIdx = harness.invoke.mock.calls.findIndex(([c]) => c === "remote_access_update");
    const issueIdx = harness.invoke.mock.calls.findIndex(([c]) => c === "device_issue_enrollment");
    expect(putIdx).toBeLessThan(issueIdx);

    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(within(scanStep).getByTestId("pair-modal-qr-svg").getAttribute("data-qr-value")).toBe(
      `${assigned}/login?mode=device&pair=K7QP-2MX2`,
    );
  });

  it("relay PUT then tunnel error and no address: says the relay isn't available yet, offers Try again, and never enrolls", async () => {
    const harness = createHarness({
      devices: [],
      relayPublicUrl: null,
      tunnelState: "error",
      tunnelError: "getaddrinfo ENOTFOUND node.egregorelabs.io",
      remoteAccess: { enabled: true, carrierMode: "relay", publicUrl: null, relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");

    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1));
    const error = await screen.findByTestId("pair-modal-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("The relay isn't available yet. Try again later.");
    expect(error.textContent).toContain("getaddrinfo ENOTFOUND node.egregorelabs.io");
    expect(error.textContent).not.toMatch(/\[[a-z_]+\]/);
    expect(screen.getByTestId("pair-modal-guard")).toBeTruthy();
    expect(screen.getByTestId("pair-modal-enable-remote-access").textContent).toContain("Try again");
    expect(screen.getByRole("button", { name: "Choose another way" })).toBeTruthy();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);

    // The page tells the same truth: relay, not connected.
    const reach = screen.getByTestId("devices-machine-reach");
    expect(reach.textContent).toContain("Egregore relay");
    expect(within(reach).getByTestId("devices-tunnel-state").textContent).toBe("Not connected");

    // Try again repeats the relay request and still does not enroll.
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(2));
    await screen.findByTestId("pair-modal-error");
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("relay stays connecting past the wait with no address: same not-available state, no enrollment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = createHarness({
      devices: [],
      relayPublicUrl: null,
      tunnelState: "connecting",
      remoteAccess: { enabled: true, carrierMode: "relay", publicUrl: null, relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");

    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1));
    const overviewsAfterPut = callsOf(harness.invoke, "devices_overview").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(callsOf(harness.invoke, "devices_overview").length).toBeGreaterThan(overviewsAfterPut + 1);
    await waitFor(() => {
      expect(screen.getByTestId("pair-modal-error").textContent).toContain(
        "The relay isn't available yet. Try again later.",
      );
    });
    expect(screen.getByTestId("pair-modal-guard")).toBeTruthy();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("relay connects during the wait: enrolls and uses the address verbatim", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const assigned = "https://relay-assigned.example.test/p/late";
    const harness = createHarness({
      devices: [],
      relayPublicUrl: null,
      tunnelState: "connecting",
      remoteAccess: { enabled: true, carrierMode: "relay", publicUrl: null, relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1));
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);

    harness.setRelayAddress(assigned);
    harness.setTunnel("connected");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(1);
    expect(within(scanStep).getByTestId("pair-modal-qr-svg").getAttribute("data-qr-value")).toBe(
      `${assigned}/login?mode=device&pair=K7QP-2MX2`,
    );
  });

  it("Choose another way closes the window and opens Change on the saved option", async () => {
    const harness = createHarness({
      devices: [],
      remoteAccess: { enabled: true, carrierMode: "direct", publicUrl: null, relayUrl: null },
    });
    const card = await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-guard");
    fireEvent.click(screen.getByRole("button", { name: "Choose another way" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());
    expect(within(card).getByTestId("devices-reach-panel")).toBeTruthy();
    expect((within(card).getByRole("radio", { name: /^None$/ }) as HTMLInputElement).checked).toBe(true);
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(0);
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("returns focus to Pair a device, keeps Tab inside the window, and closes on Escape", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness);
    const pairBtn = (await screen.findByTestId("devices-pair-btn")) as HTMLButtonElement;
    await waitFor(() => expect(pairBtn.disabled).toBe(false));
    pairBtn.focus();
    fireEvent.click(pairBtn);

    const modal = await screen.findByTestId("pair-device-modal");
    await waitFor(() => expect(modal.contains(document.activeElement)).toBe(true));
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement ?? document, { key: "Tab" });
      expect(modal.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement ?? document, { key: "Tab", shiftKey: true });
      expect(modal.contains(document.activeElement)).toBe(true);
    }
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("pair-device-modal")).toBeNull();
      expect(document.activeElement).toBe(pairBtn);
    });
  });
});

describe("Devices wiring and wording", () => {
  it("wires the Devices view across Dashboard, Nexus settings and Peer links", async () => {
    const harness = createHarness();
    const Dashboard = makeDashboard(harness.ui);
    const view = render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    fireEvent.click(screen.getByTestId("nexus-dashboard-devices-card"));
    expect(harness.openSurface).toHaveBeenCalledWith("nexus", { view: "devices" }, { title: "Nexus" });
    view.rerender(<Dashboard params={{ view: "devices" }} active updateParams={vi.fn()} />);
    expect(await screen.findByTestId("nexus-devices-view")).toBeTruthy();

    cleanup();
    const onOpenDevices = vi.fn();
    render(<PeerLinksView ui={harness.ui} onBack={vi.fn()} onOpenDevices={onOpenDevices} />);
    fireEvent.click(await screen.findByTestId("nexus-links-open-devices"));
    expect(onOpenDevices).toHaveBeenCalledTimes(1);

    cleanup();
    render(
      <NexusSettingsView
        ui={harness.ui}
        section="devices"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("nexus-settings-devices")).toBeTruthy();
    expect(screen.getByTestId("nexus-devices-view")).toBeTruthy();
    expect(screen.getAllByText("Devices & remote access").length).toBeGreaterThan(0);
  });

  it("turns Gateway error codes into plain words", () => {
    const wrap = (s: string) => new Error(`Error invoking remote method 'plugin': PluginCommandError: ${s}`);
    expect(formatDeviceError(wrap("[invalid_remote_access_url] publicUrl must use one of http:, https:"))).toBe(
      "Start the address with https://",
    );
    expect(formatDeviceError(wrap("[invalid_remote_access_url] relayUrl must use one of http:, https:, ws:, wss:"))).toBe(
      "Start the relay address with https:// or wss://",
    );
    expect(formatDeviceError(wrap("[invalid_remote_access_url] publicUrl must be a valid URL"))).toBe(
      "That isn't a web address.",
    );
    expect(formatDeviceError(wrap("[enrollment_expired] enrollment has expired"))).toBe(
      "The code expired. Start again for a new one.",
    );
    expect(formatDeviceError(wrap("[some_new_code] something odd happened"))).toBe(
      "Something odd happened",
    );
    expect(formatDeviceError(new Error("Devices scope changed; request cancelled"))).toBe(
      "The Gateway changed while this was running. Try again.",
    );
  });

  it("keeps ticket numbers and wire jargon out of the source text shown to people", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    for (const file of ["DevicesRemoteAccessView.tsx", "PairDeviceModal.tsx"]) {
      const src = fs.readFileSync(path.join(__dirname, file), "utf8");
      const jsxText = src
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join("\n");
      expect(jsxText, file).not.toMatch(/T-\d{3,}/);
      expect(jsxText, file).not.toMatch(/4403|WS\/SSE|Rename/);
      if (file === "PairDeviceModal.tsx") expect(jsxText, file).not.toMatch(/\bRevoke\b/);
      expect(jsxText, file).not.toMatch(/nx-btn-primary|nx-btn\b/);
    }
    for (const file of ["DevicesRemoteAccessView.tsx", "PairDeviceModal.tsx", "../devicesApi.ts"]) {
      const src = fs.readFileSync(path.join(__dirname, file), "utf8");
      // No per-machine host is ever built: no "${...}.host" templates, no "<x>.node.egregorelabs.io".
      expect(src, file).not.toMatch(/\$\{[^}]+\}\.[a-z0-9-]+\./i);
      expect(src, file).not.toMatch(/[a-z0-9-]+\.node\.egregorelabs\.io/i);
    }
  });
});

describe("Devices page self-review fixes", () => {
  it("with proxy and no address, the Through row and Change agree and nothing claims the relay", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "proxy", publicUrl: null, relayUrl: null },
    });
    const card = await renderView(harness);
    const reach = within(card).getByTestId("devices-machine-reach");
    expect(reach.textContent).toContain("Tunnel");
    expect(within(reach).getByTestId("devices-reach-missing").textContent).toBe("No address yet");
    expect(reach.textContent).not.toMatch(/relay/i);
    expect(reach.textContent).not.toContain("node.egregorelabs.io");
    expect(within(card).getByText(/Not reachable yet/)).toBeTruthy();
    expect(within(card).queryByText("Waiting for an address")).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Change" }));
    const selected = within(card)
      .getAllByRole("radio")
      .find((radio) => (radio as HTMLInputElement).checked);
    expect(selected?.getAttribute("aria-label")).toBe("Tunnel");
    expect((within(card).getByLabelText("Public address") as HTMLInputElement).value).toBe("");
  });

  it("with direct and no publicUrl, shows Your network only / No relay and selects None", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "direct", publicUrl: null, relayUrl: null },
    });
    const card = await renderView(harness);
    const reach = within(card).getByTestId("devices-machine-reach");
    expect(reach.textContent).toContain("Your network only");
    expect(within(reach).getByTestId("devices-no-relay-tag").textContent).toBe("No relay");
    expect(reach.textContent).not.toContain("node.egregorelabs.io");

    fireEvent.click(within(card).getByRole("button", { name: "Change" }));
    const selected = within(card)
      .getAllByRole("radio")
      .find((radio) => (radio as HTMLInputElement).checked);
    expect(selected?.getAttribute("aria-label")).toBe("None");
  });

  it("shows the relay only when the saved carrier is the relay", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    const card = await renderView(harness);
    const reach = within(card).getByTestId("devices-machine-reach");
    expect(reach.textContent).toContain("Egregore relay");
    expect(within(reach).queryByTestId("devices-reach-missing")).toBeNull();
  });

  it("draws Change as a plain small Lens button, not an accent link", async () => {
    const harness = createHarness();
    const card = await renderView(harness);
    const change = within(card).getByRole("button", { name: "Change" });
    expect(change.classList.contains("lens-button")).toBe(true);
    expect(change.getAttribute("data-lens-variant")).toBe("ghost");
    expect(change.getAttribute("data-lens-size")).toBe("sm");
  });

  it("opens the machine details below the info mark", async () => {
    const harness = createHarness();
    const card = await renderView(harness);
    fireEvent.focus(within(card).getByRole("button", { name: "About this machine" }));
    const details = await waitFor(() => {
      const el = document.querySelector(".lens-tooltip-content[data-side]");
      if (!el) throw new Error("details not open");
      return el;
    });
    expect(details.getAttribute("data-side")).toBe("bottom");
  });
});

describe("Pairing waits for the Gateway's pairing capability", () => {
  it("Gateway without the capability (26f55a9a): Pair opens to 'available after the next update', no code, no QR; approve and remove still work", async () => {
    const now = Date.now();
    const harness = createHarness({
      pairingCapability: "missing",
      remoteAccess: { enabled: true },
      enrollments: [
        {
          enrollmentId: "denr_waiting",
          confirmationCode: "482 913",
          label: "iPhone 15",
          deviceKind: "phone",
          authKind: "webauthn_es256",
          publicKeyFingerprint: "fp",
          credentialId: "cred",
          status: "claimed",
          expiresAt: now + 300_000,
          createdAt: now - 90_000,
          claimedAt: now - 60_000,
          resolvedAt: null,
          approvedDeviceId: null,
        },
      ],
    });
    await renderView(harness);
    const pairBtn = await openPair();
    expect(pairBtn.textContent).toContain("Pair a device");

    const unsupported = await screen.findByTestId("pair-modal-unsupported");
    expect(unsupported.textContent).toContain("Pairing your phone is available after the next update.");
    const modal = screen.getByTestId("pair-device-modal");
    expect(within(modal).queryByTestId("pair-modal-guard")).toBeNull();
    expect(within(modal).queryByTestId("pair-modal-qr-svg")).toBeNull();
    expect(within(modal).queryByTestId("pair-modal-pairing-code")).toBeNull();
    const actionNames = within(modal)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim());
    expect(new Set(actionNames)).toEqual(new Set(["Close"]));
    await act(async () => {
      await Promise.resolve();
    });
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(0);

    const closeButtons = within(modal).getAllByRole("button", { name: "Close" });
    fireEvent.click(closeButtons[closeButtons.length - 1]!);
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());

    // Waiting devices can still be approved, and devices removed.
    fireEvent.click(
      within(screen.getByTestId("pending-claim-denr_waiting")).getByRole("button", { name: "Approve" }),
    );
    await waitFor(() => expect(callsOf(harness.invoke, "device_approve_enrollment")).toHaveLength(1));
    const row = await screen.findByTestId("paired-device-dev_iphone");
    openMenu(within(row).getByRole("button", { name: "More for Owner's iPhone" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Remove this device/ }));
    await waitFor(() => expect(callsOf(harness.invoke, "device_revoke")).toHaveLength(1));
  });

  it("the empty-state Pair behaves the same without the capability, even when remote access is off", async () => {
    const harness = createHarness({ pairingCapability: "missing", devices: [] });
    await renderView(harness);
    fireEvent.click(within(await screen.findByTestId("devices-empty")).getByRole("button", { name: "Pair a device" }));
    expect(await screen.findByTestId("pair-modal-unsupported")).toBeTruthy();
    expect(screen.queryByTestId("pair-modal-guard")).toBeNull();
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(0);
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("never shows or uses a per-node qrPayload.publicUrl when pairing is unsupported", async () => {
    const perNode = "https://pop-os.node.egregorelabs.io";
    for (const pairingCapability of [
      "missing",
      { sharedPasskeyDomain: "node.egregorelabs.io", relayBlind: true, ready: false },
      { sharedPasskeyDomain: "node.egregorelabs.io", relayBlind: false, ready: true },
      { sharedPasskeyDomain: null, relayBlind: false, ready: true },
    ] as const) {
      const harness = createHarness({
        pairingCapability,
        qrPublicUrl: perNode,
        remoteAccess: { enabled: true },
      });
      await renderView(harness);
      await openPair();
      await screen.findByTestId("pair-modal-unsupported");
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.body.textContent).not.toContain("pop-os.node.egregorelabs.io");
      expect(document.querySelector("[data-qr-value]")).toBeNull();
      expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
      cleanup();
    }
  });

  it("with the capability present the normal flow issues a code and shows the QR", async () => {
    const harness = createHarness({
      pairingCapability: { sharedPasskeyDomain: "node.egregorelabs.io", relayBlind: true, ready: true },
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    await openPair();
    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(within(scanStep).getByTestId("pair-modal-qr-svg")).toBeTruthy();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(1);
    expect(screen.queryByTestId("pair-modal-unsupported")).toBeNull();
  });

  it("own domain (direct https): sharedPasskeyDomain null with ready and relayBlind still pairs", async () => {
    const harness = createHarness({
      pairingCapability: { sharedPasskeyDomain: null, relayBlind: true, ready: true },
      remoteAccess: { enabled: true, carrierMode: "direct", publicUrl: "https://nexus.example.com" },
    });
    await renderView(harness);
    await openPair();
    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(screen.queryByTestId("pair-modal-unsupported")).toBeNull();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(1);
    expect(within(scanStep).getByTestId("pair-modal-qr-svg").getAttribute("data-qr-value")).toBe(
      "https://nexus.example.com/login?mode=device&pair=K7QP-2MX2",
    );
  });

  it("pairingSupported follows the Gateway: ready and relayBlind (ready owns the relay-domain rule)", () => {
    const ra = (pairing?: unknown) =>
      ({ remoteAccess: { enabled: true, carrierMode: "relay", publicUrl: null, relayUrl: null, policyRevision: 1, updatedAt: 0, ...(pairing === undefined ? {} : { pairing }) } }) as never;
    const full = { sharedPasskeyDomain: "node.egregorelabs.io", relayBlind: true, ready: true };
    expect(pairingSupported(null)).toBe(false);
    expect(pairingSupported(ra())).toBe(false);
    expect(pairingSupported(ra(null))).toBe(false);
    expect(pairingSupported(ra({ ...full, ready: false }))).toBe(false);
    expect(pairingSupported(ra({ ...full, relayBlind: false }))).toBe(false);
    expect(pairingSupported(ra({ ...full, sharedPasskeyDomain: null }))).toBe(true);
    expect(pairingSupported(ra({ ...full, sharedPasskeyDomain: "" }))).toBe(true);
    expect(pairingSupported(ra({ sharedPasskeyDomain: null, relayBlind: false, ready: true }))).toBe(false);
    expect(pairingSupported(ra({ ...full, ready: "true" }))).toBe(false);
    expect(pairingSupported(ra(full))).toBe(true);
  });
});
