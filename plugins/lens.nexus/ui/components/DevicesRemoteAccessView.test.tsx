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
import {
  DevicesRemoteAccessView,
  devicesPageFromParams,
  type DevicesPage,
} from "./DevicesRemoteAccessView";
import { SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { RELAY_CONSENT_WORDING } from "../ownerAuthPolicy";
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
    // One channel, so the home is the dashboard, not "Your first conversation".
    threads: [{ name: "general", threadId: "t_general", members: [], lastAt: 1 }],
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
    label: "Principal's iPhone",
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
        ownerName: "Principal",
        webAuthnRpId: policy.publicUrl ? new URL(policy.publicUrl).hostname : null,
        remoteAccessEnabled: policy.enabled,
        directLoopback: true,
        principalType: "human",
        nodeId: NODE_ID,
        keyEpoch: 2,
        localOperatorName: "Principal",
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
        node: options.localNode === undefined ? "workstation" : options.localNode,
        ownerName: "Principal",
        links: [
          {
            node: "other-computer",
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
      return { node: options.localNode === undefined ? "workstation" : options.localNode, invites: [] };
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

function waitingEnrollment(now: number, enrollmentId = "denr_waiting", label = "iPhone 15"): DeviceEnrollment {
  return {
    enrollmentId,
    confirmationCode: "482 913",
    label,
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
  };
}

function callsOf(invoke: ReturnType<typeof vi.fn>, cmd: string) {
  return invoke.mock.calls.filter(([name]) => name === cmd);
}

async function renderView(
  harness: ReturnType<typeof createHarness>,
  extra: {
    onOpenPeerLinks?: () => void;
    onOpenSettings?: (section?: string) => void;
    initialPage?: DevicesPage;
  } = {},
) {
  render(
    <DevicesRemoteAccessView
      ui={harness.ui}
      onBack={vi.fn()}
      onOpenPeerLinks={extra.onOpenPeerLinks}
      onOpenSettings={extra.onOpenSettings}
      initialPage={extra.initialPage}
    />,
  );
  const lead = await screen.findByTestId(
    extra.initialPage?.kind === "reach"
      ? "reach-lead"
      : extra.initialPage && extra.initialPage.kind !== "devices"
        ? "nexus-devices-view"
        : "devices-lead",
  );
  return lead;
}

/** Open the Remote access tab and return its Reach panel. */
async function openReach() {
  fireEvent.click(screen.getByRole("button", { name: "Remote access" }));
  return screen.findByTestId("devices-reach-panel");
}

function radio(scope: HTMLElement, option: string) {
  return within(within(scope).getByTestId(`reach-option-${option}`)).getByRole("radio") as HTMLInputElement;
}

function checkboxIn(testId: string) {
  return within(screen.getByTestId(testId)).getByRole("checkbox") as HTMLInputElement;
}

async function openPair() {
  const pairBtn = await screen.findByTestId("devices-pair-btn");
  await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(pairBtn);
  return pairBtn as HTMLButtonElement;
}

/** The pairing page's state: guard, waiting, compare, done, terminal… */
function pairStep() {
  return screen.getByTestId("pair-device-modal").getAttribute("data-step");
}

async function findPairStep(step: string) {
  const panel = await screen.findByTestId("pair-device-modal");
  await waitFor(() => expect(panel.getAttribute("data-step")).toBe(step));
  return panel;
}

/** A device claimed the code: Preview request opens the compare step. */
async function reviewRequest() {
  const preview = await screen.findByTestId("pair-modal-preview-request");
  await waitFor(() => expect((preview as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(preview);
  return screen.findByTestId("pair-modal-step2");
}

describe("Devices & remote access page", () => {
  it("shows the v5 page: Access header, tabs, This machine lead, Your devices and Owner, and no ticket numbers", async () => {
    const harness = createHarness();
    const lead = await renderView(harness);

    expect(screen.getByRole("heading", { name: "Devices & remote access" })).toBeTruthy();
    expect(screen.getByText("Manage who can reach this machine and what they can do.")).toBeTruthy();
    const tabs = screen.getByRole("navigation", { name: "Access" });
    expect(within(tabs).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Devices",
      "Remote access",
      "Machines",
    ]);
    expect(within(tabs).getByRole("button", { name: "Devices" }).getAttribute("aria-current")).toBe("page");
    expect(within(lead).getByText("This machine")).toBeTruthy();
    await waitFor(() => expect(within(lead).getByTestId("devices-machine-name").textContent).toBe("workstation"));
    expect(lead.textContent).toContain("Remote access is off");
    expect(within(lead).getByRole("button", { name: "Manage access" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Pair a device/ }).getAttribute("data-lens-variant")).toBe("primary");

    const owner = screen.getByTestId("devices-owner-group");
    expect(within(owner).getByText("Principal")).toBeTruthy();
    expect(within(owner).getByText("Signed in on workstation")).toBeTruthy();
    expect(within(owner).getByText("Add a passkey")).toBeTruthy();
    await waitFor(() => expect(within(owner).getByText("One linked machine")).toBeTruthy());

    // Node internals stay off the Devices page.
    expect(screen.queryByText(NODE_ID)).toBeNull();
    expect(screen.queryByText(FINGERPRINT)).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/\bT-\d+/);
    expect(text).not.toMatch(/4403/);
    expect(text).not.toMatch(/WS\/SSE/);
  });

  it("falls back to a plain machine label when the hostname is not known", async () => {
    const harness = createHarness({ localNode: null });
    const lead = await renderView(harness);
    expect(within(lead).getByTestId("devices-machine-name").textContent).toBe("This computer");
    expect(lead.textContent).not.toContain(NODE_ID);
  });

  it("keeps node details on This machine behind the info mark, below it", async () => {
    const harness = createHarness();
    await renderView(harness, { initialPage: { kind: "machine" } });
    const card = await screen.findByTestId("devices-machine-card");
    await waitFor(() => expect(within(card).getByTestId("devices-machine-name").textContent).toBe("workstation"));
    expect(screen.getByRole("heading", { name: "This machine" })).toBeTruthy();
    expect(screen.getByText("See where workstation is reachable and manage its links.")).toBeTruthy();
    expect(screen.queryByText(NODE_ID)).toBeNull();
    fireEvent.focus(await within(card).findByRole("button", { name: "About this machine" }));
    expect((await screen.findAllByText("Node key")).length).toBeGreaterThan(0);
    expect(screen.queryByText(NODE_ID)).toBeNull();
    const details = document.querySelector(".lens-tooltip-content[data-side]");
    expect(details?.getAttribute("data-side")).toBe("bottom");
    expect(within(card).getByTestId("machine-local-connection").textContent).toContain("This machine · Connected");
    expect(within(card).getByTestId("machine-remote-access").textContent).toContain("Off");
    expect(within(card).getByTestId("machine-owner-identity").textContent).toContain("Principal");
    fireEvent.click(within(card).getByTestId("machine-remote-access"));
    expect(await screen.findByTestId("devices-reach-panel")).toBeTruthy();
  });

  it("Remote access selects the saved relay, and defaults to None (no relay) when nothing is set", async () => {
    let harness = createHarness({
      defaultRelayUrl: "https://relay.default.example",
      remoteAccess: { carrierMode: "relay", relayUrl: "https://relay.default.example" },
    });
    await renderView(harness);
    let panel = await openReach();
    expect(radio(panel, "self_hosted_relay").checked).toBe(true);
    expect((within(panel).getByLabelText("HTTPS address") as HTMLInputElement).value).toBe(
      "https://relay.default.example",
    );
    cleanup();

    // Neither set: None, never prefilling node.egregorelabs.io.
    harness = createHarness({ defaultRelayUrl: null, remoteAccess: { carrierMode: "none" } });
    await renderView(harness);
    panel = await openReach();
    expect(radio(panel, "none").checked).toBe(true);
    expect(screen.getByTestId("reach-lead").textContent).not.toContain("node.egregorelabs.io");
    expect(within(panel).queryByLabelText("HTTPS address")).toBeNull();
    // Nothing changed: Apply waits for a change.
    expect((within(panel).getByTestId("reach-apply") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(radio(panel, "egregore_relay"));
    fireEvent.click(radio(panel, "none"));
    expect((within(panel).getByTestId("reach-apply") as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers None, Egregore relay (with its consent line), Self-hosted relay, Tunnel and Your own domain with field checks", async () => {
    const harness = createHarness();
    await renderView(harness);
    const panel = await openReach();
    expect(screen.getByRole("heading", { name: "Remote access" })).toBeTruthy();
    expect(screen.getByText("Control how phones and browsers reach workstation.")).toBeTruthy();

    const labels = within(panel).getAllByRole("radio").map((el) => el.closest("label")?.textContent ?? "");
    expect(labels.join("|")).toMatch(/None/);
    expect(labels.join("|")).toMatch(/Egregore relay/);
    expect(labels.join("|")).toMatch(/Self-hosted relay/);
    expect(labels.join("|")).toMatch(/Tunnel/);
    expect(labels.join("|")).toMatch(/Your own domain/);
    expect(within(panel).queryByLabelText("HTTPS address")).toBeNull();

    fireEvent.click(radio(panel, "egregore_relay"));
    expect(panel.textContent).toContain(RELAY_CONSENT_WORDING);

    fireEvent.click(radio(panel, "proxy"));
    const publicInput = within(panel).getByLabelText("HTTPS address");
    fireEvent.change(publicInput, { target: { value: "nexus.example.ts.net" } });
    expect(within(panel).getByTestId("reach-field-error").textContent).toBe(
      "Start the address with https://",
    );
    expect((within(panel).getByTestId("reach-apply") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(publicInput, { target: { value: "https://nexus.example.ts.net" } });
    expect(within(panel).queryByTestId("reach-field-error")).toBeNull();

    harness.pushFail(
      "remote_access_update",
      "Error invoking remote method 'plugin': PluginCommandError: [invalid_remote_access_url] publicUrl cannot contain embedded credentials",
    );
    fireEvent.click(within(panel).getByTestId("reach-apply"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: false,
        carrierMode: "proxy",
        publicUrl: "https://nexus.example.ts.net",
      });
    });
    const fieldError = await within(panel).findByTestId("reach-field-error");
    expect(fieldError.textContent).toBe("Leave the user name and password out of the address.");
    expect(document.body.textContent).not.toContain("[invalid_remote_access_url]");

    // Own domain maps to the direct carrier.
    fireEvent.click(radio(panel, "direct"));
    fireEvent.change(within(panel).getByLabelText("HTTPS address"), {
      target: { value: "https://nexus.example.com" },
    });
    fireEvent.click(within(panel).getByTestId("reach-apply"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: false,
        carrierMode: "direct",
        publicUrl: "https://nexus.example.com",
      });
    });
  });

  it("the Current route card says Reachable at the Gateway's address, and Relay connected only when the tunnel is", async () => {
    let harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "connected",
    });
    await renderView(harness, { initialPage: { kind: "reach" } });
    let lead = screen.getByTestId("reach-lead");
    expect(lead.textContent).toContain("Relay connected");
    expect(lead.textContent).toContain("Reachable at https://node.egregorelabs.io");
    cleanup();

    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "connecting",
    });
    await renderView(harness, { initialPage: { kind: "reach" } });
    lead = screen.getByTestId("reach-lead");
    expect(lead.textContent).toContain("Relay connecting");
    expect(lead.textContent).not.toContain("Relay connected");
    cleanup();

    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      tunnelState: "error",
      tunnelError: "getaddrinfo ENOTFOUND node.egregorelabs.io",
    });
    await renderView(harness, { initialPage: { kind: "reach" } });
    expect(screen.getByTestId("reach-lead").textContent).toContain("Relay not connected");
    expect(screen.getByTestId("devices-tunnel-error").textContent).toContain("Couldn't reach the relay");
    expect(screen.getByTestId("devices-tunnel-error").textContent).toContain(
      "getaddrinfo ENOTFOUND node.egregorelabs.io",
    );
    cleanup();

    harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "proxy", publicUrl: "https://nexus.other-computer.ts.net" },
    });
    await renderView(harness, { initialPage: { kind: "reach" } });
    lead = screen.getByTestId("reach-lead");
    expect(lead.textContent).toContain("Reachable at https://nexus.other-computer.ts.net");
    expect(lead.textContent).not.toMatch(/relay/i);
  });

  it("shows effectivePublicUrl exactly as returned and never makes up a per-machine host", async () => {
    const opaque = "https://reach.example.test/p/Zx9";
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      relayPublicUrl: opaque,
    });
    await renderView(harness, { initialPage: { kind: "reach" } });
    expect(screen.getByTestId("reach-lead").textContent).toContain(`Reachable at ${opaque}.`);
    const text = document.body.textContent ?? "";
    // copy ends sentences with "workstation."; the property is that no host is made up after the name.
    expect(text).not.toMatch(/workstation\.[a-z0-9]/);
    expect(text).not.toMatch(/7c45f2b5[.-]/);
    expect(text).not.toMatch(/[a-z0-9-]+\.node\.egregorelabs\.io/);

    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    await openPair();
    const scanStep = await screen.findByTestId("pair-modal-step1");
    expect(within(scanStep).getByTestId("pair-modal-qr-svg").getAttribute("data-qr-value")).toBe(
      `${opaque}/login?mode=device&pair=K7QP-2MX2`,
    );
  });

  it("turns remote access on with Apply changes in local direct mode (no relay), and shows a failure next to the form", async () => {
    const harness = createHarness({ remoteAccess: { carrierMode: "none" } });
    await renderView(harness);
    const panel = await openReach();
    const switchEl = checkboxIn("ra-switch");
    expect(switchEl.checked).toBe(false);
    expect(within(panel).getByText("Turn off to disconnect phones and browsers immediately.")).toBeTruthy();

    harness.pushFail(
      "remote_access_update",
      "PluginCommandError: [device_authority_sync_failed] daemon device authority sync failed",
    );
    fireEvent.click(switchEl);
    fireEvent.click(within(panel).getByTestId("reach-apply"));
    const error = await within(panel).findByTestId("reach-field-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).not.toMatch(/\[[a-z_]+\]/);
    expect(error.textContent).toContain("Nexus didn't confirm the change");

    fireEvent.click(within(panel).getByTestId("reach-apply"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenLastCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "direct",
        relayUrl: null,
      });
    });
    await waitFor(() => expect(checkboxIn("ra-switch").checked).toBe(true));
    expect(screen.getByTestId("reach-lead").textContent).toContain("Your network only");
  });

  it("lists devices as rows into their page; the device page stages See and Message (no Operate) and saves", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness);

    const row = await screen.findByTestId("paired-device-dev_iphone");
    expect(row.textContent).toContain("Principal's iPhone · Phone");
    expect(row.textContent).toContain("Last active 4 minutes ago");
    expect(within(row).getByText("Online")).toBeTruthy();
    fireEvent.click(row);

    const detail = await screen.findByTestId("device-detail-dev_iphone");
    expect(screen.getByRole("heading", { name: "Principal's iPhone · Phone" })).toBeTruthy();
    expect(screen.getByText(/^Paired with workstation on /)).toBeTruthy();
    const see = checkboxIn("device-scope-read");
    const message = checkboxIn("device-scope-message");
    expect(see.checked).toBe(true);
    expect(message.checked).toBe(false);
    expect(document.body.textContent).not.toMatch(/Operate|Rename/);
    const save = within(detail).getByTestId("device-save-access") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(message);
    expect(callsOf(harness.invoke, "device_update_grants")).toHaveLength(0);
    fireEvent.click(save);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_iphone",
        scopes: ["read", "message"],
      });
    });
    await waitFor(() => expect(checkboxIn("device-scope-message").checked).toBe(true));
    expect(detail.textContent).toContain("On your network");
    expect(detail.textContent).toContain("Last seen");
  });

  it("removes a device only after Confirm removal, then shows it under a closed Removed fold", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness);
    fireEvent.click(await screen.findByTestId("paired-device-dev_iphone"));
    fireEvent.click(await screen.findByTestId("device-remove"));
    expect(callsOf(harness.invoke, "device_revoke")).toHaveLength(0);
    const confirm = screen.getByTestId("device-remove-confirm");
    expect(confirm.textContent).toContain("Disconnect this phone from workstation?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm removal" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_revoke", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_iphone",
      });
    });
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
    await renderView(harness, { initialPage: { kind: "device", deviceId: "dev_msg" } });
    await screen.findByTestId("device-detail-dev_msg");
    expect(checkboxIn("device-scope-read").checked).toBe(false);
    fireEvent.click(checkboxIn("device-scope-message"));
    fireEvent.click(screen.getByTestId("device-save-access"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_msg",
        scopes: ["operate"],
      });
    });
    await waitFor(() => expect(checkboxIn("device-scope-message").checked).toBe(false));
    fireEvent.click(checkboxIn("device-scope-read"));
    fireEvent.click(screen.getByTestId("device-save-access"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_msg",
        scopes: ["read", "operate"],
      });
    });
  });

  it("shows a device action failure on the device page in plain words", async () => {
    const harness = createHarness({ remoteAccess: { enabled: true } });
    await renderView(harness, { initialPage: { kind: "device", deviceId: "dev_iphone" } });
    await screen.findByTestId("device-detail-dev_iphone");

    harness.pushFail("device_update_grants", "PluginCommandError: [device_revoked] cannot update grants on a revoked device");
    fireEvent.click(checkboxIn("device-scope-message"));
    fireEvent.click(screen.getByTestId("device-save-access"));
    expect((await screen.findByTestId("device-error-dev_iphone")).textContent).toBe(
      "This device was already removed.",
    );

    harness.pushFail("device_revoke", "PluginCommandError: [device_not_found] device not found");
    fireEvent.click(screen.getByTestId("device-remove"));
    fireEvent.click(screen.getByTestId("device-confirm-removal"));
    await waitFor(() => {
      expect(screen.getByTestId("device-error-dev_iphone").textContent).toBe(
        "This device is no longer known to Nexus.",
      );
    });
    expect(screen.getByTestId("device-detail-dev_iphone")).toBeTruthy();
  });

  it("a pending request row opens Does the code match?; Approve device approves with the chosen access and opens the device", async () => {
    const now = Date.now();
    const harness = createHarness({
      remoteAccess: { enabled: true },
      enrollments: [waitingEnrollment(now)],
    });
    await renderView(harness);
    const claim = await screen.findByTestId("pending-claim-denr_waiting");
    expect(claim.textContent).toContain("Pending request");
    expect(claim.textContent).toContain("Compare codes before approving");
    fireEvent.click(claim);

    const reviewStep = await screen.findByTestId("pair-modal-step2");
    expect(screen.getByRole("heading", { name: "Does the code match?" })).toBeTruthy();
    expect(screen.getByText("Check the number shown on your iPhone 15 before approving this device.")).toBeTruthy();
    expect(within(reviewStep).getByTestId("pair-modal-confirmation-code").textContent).toBe("482 913");
    expect(reviewStep.textContent).toContain("Read conversations and activity.");
    expect(reviewStep.textContent).toContain("Send messages as you.");

    harness.pushFail(
      "device_approve_enrollment",
      "PluginCommandError: [confirmation_code_mismatch] confirmation code does not match",
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }));
    expect((await screen.findByTestId("pair-modal-error")).textContent).toBe(
      "The codes don't match. Don't approve this device.",
    );

    fireEvent.click(checkboxIn("pair-scope-message"));
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }));
    await waitFor(() => {
      expect(callsOf(harness.invoke, "device_approve_enrollment").at(-1)?.[1]).toEqual({
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_waiting",
        confirmationCode: "482 913",
      });
      expect(harness.invoke).toHaveBeenCalledWith("device_update_grants", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_denr_waiting",
        scopes: ["read", "message"],
      });
    });
    expect(await screen.findByTestId("device-detail-dev_denr_waiting")).toBeTruthy();
  });

  it("Waiting devices lists each request with Waiting, Decline and Compare code, and says when one is declined", async () => {
    const now = Date.now();
    const harness = createHarness({
      remoteAccess: { enabled: true },
      enrollments: [waitingEnrollment(now), waitingEnrollment(now, "denr_second", "Pixel")],
    });
    await renderView(harness);
    const many = await screen.findByTestId("devices-pending-requests");
    expect(many.textContent).toContain("Two pending requests");
    fireEvent.click(many);

    expect(screen.getByRole("heading", { name: "Waiting devices" })).toBeTruthy();
    expect(screen.getByText("Two requests")).toBeTruthy();
    const first = screen.getByTestId("pending-claim-denr_waiting");
    expect(first.textContent).toContain("iPhone 15");
    expect(first.textContent).toContain("Phone · Requested 1 minute ago");
    expect(within(first).getByText("Waiting")).toBeTruthy();

    fireEvent.click(within(first).getByRole("button", { name: "Decline" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_refuse_enrollment", {
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_waiting",
      });
    });
    expect((await screen.findByTestId("devices-declined")).textContent).toContain(
      "Request from iPhone 15 declined.",
    );
    await waitFor(() => expect(screen.queryByTestId("pending-claim-denr_waiting")).toBeNull());

    fireEvent.click(
      within(screen.getByTestId("pending-claim-denr_second")).getByRole("button", { name: "Compare code" }),
    );
    expect(await screen.findByTestId("pair-modal-step2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Codes differ" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("device_refuse_enrollment", {
        expectedGatewayUrl: GATEWAY,
        enrollmentId: "denr_second",
      });
    });
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();
  });

  it("shows an empty Your devices state with Pair a device in the header", async () => {
    const harness = createHarness({ devices: [] });
    await renderView(harness);
    const empty = await screen.findByTestId("devices-empty");
    expect(within(empty).getByText("No devices yet")).toBeTruthy();
    expect(screen.getByTestId("devices-pair-btn").textContent).toContain("Pair a device");
  });

  it("Owner rows open Owner identity, Create passkey, Machines and all Nexus settings", async () => {
    const harness = createHarness();
    const onOpenPeerLinks = vi.fn();
    const onOpenSettings = vi.fn();
    await renderView(harness, { onOpenPeerLinks, onOpenSettings });
    fireEvent.click(await screen.findByTestId("devices-open-peer-links"));
    expect(onOpenPeerLinks).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("devices-all-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    expect(onOpenPeerLinks).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId("devices-add-passkey"));
    expect(await screen.findByRole("heading", { name: "Create your passkey" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByTestId("devices-owner-row"));
    expect(await screen.findByRole("heading", { name: "Owner identity" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();
  });

  it("Who can connect on Remote access opens Devices and Machines", async () => {
    const harness = createHarness();
    const onOpenPeerLinks = vi.fn();
    await renderView(harness, { onOpenPeerLinks });
    await openReach();
    fireEvent.click(screen.getByTestId("devices-links-row"));
    expect(onOpenPeerLinks).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("One paired device"));
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();
  });

  it("shows a failed load in place of the page, and a failed refresh as an alert with Try again", async () => {
    const harness = createHarness();
    harness.pushFail("devices_overview", "PluginCommandError: [forbidden] owner device management requires a local human admin");
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);
    const loadError = await screen.findByTestId("devices-load-error");
    expect(loadError.textContent).toContain("Lens isn't allowed to manage devices on this Gateway.");
    expect(loadError.textContent).not.toContain("[forbidden]");
    fireEvent.click(within(loadError).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();

    // A later failed refresh keeps the page and says so, with Try again.
    fireEvent.click(await screen.findByTestId("paired-device-dev_iphone"));
    harness.pushFail("devices_overview", "Gateway overview unavailable");
    fireEvent.click(checkboxIn("device-scope-message"));
    fireEvent.click(screen.getByTestId("device-save-access"));
    const refreshError = await screen.findByTestId("devices-refresh-error");
    expect(refreshError.getAttribute("role")).toBe("alert");
    expect(refreshError.textContent).toContain("Couldn't refresh");
    expect(refreshError.textContent).toContain("Gateway overview unavailable");
    expect(screen.getByTestId("device-detail-dev_iphone")).toBeTruthy();
    fireEvent.click(within(refreshError).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("devices-refresh-error")).toBeNull());
  });
});

describe("Pair a device page", () => {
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

    const guard = await findPairStep("guard");
    expect(guard.textContent).toContain("Remote access is off on workstation");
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
    expect(screen.getByRole("heading", { name: "Pair a device" })).toBeTruthy();
    expect(
      screen.getByText("Scan the code on workstation with your phone’s camera. Then compare the number on both devices."),
    ).toBeTruthy();
    expect(screen.getByTestId("pair-modal-countdown").textContent).toMatch(/^0[45]:\d\d$/);
    expect(screen.getByText(/Waiting for your device ·/).textContent).toMatch(/remaining$/);
    // The code stays folded until Use a pairing code.
    expect(screen.queryByTestId("pair-modal-pairing-code")).toBeNull();
    expect((screen.getByTestId("pair-modal-preview-request") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Use a pairing code" }));
    expect(screen.getByTestId("pair-modal-pairing-code").textContent).toBe("K7QP-2MX2");
    fireEvent.click(screen.getByTestId("pair-modal-copy-url"));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUrl));

    harness.markClaimed("denr_new_1", "iPhone 15");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const reviewStep = await reviewRequest();
    expect(screen.getByText("Check the number shown on your iPhone 15 before approving this device.")).toBeTruthy();
    expect(within(reviewStep).getByTestId("pair-modal-confirmation-code").textContent).toBe("482 913");
    expect(checkboxIn("pair-scope-read").checked).toBe(true);
    expect(checkboxIn("pair-scope-message").checked).toBe(false);
    expect(reviewStep.textContent).not.toMatch(/Operate/);
    fireEvent.click(checkboxIn("pair-scope-message"));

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
    // Approved with no grants problem: the new device's page opens.
    expect(await screen.findByTestId("device-detail-dev_denr_new_1")).toBeTruthy();
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();
  });

  it("keeps a configured tunnel when turning remote access on for pairing", async () => {
    const harness = createHarness({
      remoteAccess: { carrierMode: "proxy", publicUrl: "https://nexus.other-computer.ts.net" },
    });
    await renderView(harness);
    await openPair();
    const guard = await findPairStep("guard");
    expect(guard.textContent).toContain("nexus.other-computer.ts.net");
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
    await findPairStep("guard");

    // 1. PUT fails: stays on step 0 with a visible error.
    harness.pushFail("remote_access_update", "PluginCommandError: [forbidden] owner device management requires a local human admin");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    let modalError = await screen.findByTestId("pair-modal-error");
    expect(modalError.getAttribute("role")).toBe("alert");
    expect(modalError.textContent).toContain("Couldn't turn on remote access");
    expect(modalError.textContent).toContain("Lens isn't allowed to manage devices on this Gateway.");
    expect(pairStep()).toBe("guard");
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
    expect(pairStep()).not.toBe("terminal");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await waitFor(() => expect(screen.queryByTestId("pair-modal-error")).toBeNull());

    // 4. Approval fails: visible in the window.
    harness.markClaimed("denr_new_1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await reviewRequest();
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
    await reviewRequest();
    fireEvent.click(checkboxIn("pair-scope-message"));
    harness.pushFail("device_update_grants", "Gateway overview unavailable");
    fireEvent.click(screen.getByTestId("pair-modal-approve"));
    await waitFor(() => expect(pairStep()).toBe("done"));
    expect(screen.getByTestId("pair-device-modal").textContent).toContain("iPhone 15 is one of your devices");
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
    await findPairStep("guard");

    harness.pushFail("devices_overview", "Gateway overview unavailable");
    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(pairStep()).toBe("refresh-error"));
    expect(screen.getByTestId("pair-device-modal").textContent).toContain("Couldn't refresh");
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
    await reviewRequest();
    const atClaim = callsOf(harness.invoke, "devices_overview").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(callsOf(harness.invoke, "devices_overview").length).toBeGreaterThan(atClaim);

    harness.setEnrollmentStatus("denr_new_1", "expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await waitFor(() => expect(pairStep()).toBe("terminal"));
    expect(screen.getByTestId("pair-device-modal").textContent).toContain("The code expired");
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
    await reviewRequest();
    harness.setEnrollmentStatus("denr_new_2", "approved");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await waitFor(() => expect(pairStep()).toBe("done"));
    expect(screen.getByTestId("pair-device-modal").textContent).toContain("iPad is one of your devices");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    await openPair();
    await screen.findByTestId("pair-modal-step1");
    harness.markClaimed("denr_new_3", "Watch");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    await reviewRequest();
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

    const guard = await findPairStep("guard");
    expect(guard.textContent).toContain("Phones can't reach workstation yet");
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
    await findPairStep("guard");

    fireEvent.click(screen.getByTestId("pair-modal-enable-remote-access"));
    await waitFor(() => expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(1));
    const error = await screen.findByTestId("pair-modal-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("The relay isn't available yet. Try again later.");
    expect(error.textContent).toContain("getaddrinfo ENOTFOUND node.egregorelabs.io");
    expect(error.textContent).not.toMatch(/\[[a-z_]+\]/);
    expect(pairStep()).toBe("guard");
    expect(screen.getByTestId("pair-modal-enable-remote-access").textContent).toContain("Try again");
    expect(screen.getByRole("button", { name: "Choose another way" })).toBeTruthy();
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);

    // The page tells the same truth: relay, not connected.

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
    await findPairStep("guard");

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
    expect(pairStep()).toBe("guard");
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
    await findPairStep("guard");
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

  it("Choose another way leaves pairing for Remote access on the saved option", async () => {
    const harness = createHarness({
      devices: [],
      remoteAccess: { enabled: true, carrierMode: "direct", publicUrl: null, relayUrl: null },
    });
    await renderView(harness);
    await openPair();
    await findPairStep("guard");
    fireEvent.click(screen.getByRole("button", { name: "Choose another way" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());
    const panel = await screen.findByTestId("devices-reach-panel");
    expect(radio(panel, "none").checked).toBe(true);
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(0);
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("Cancel leaves the pair page for Devices and stops waiting for the device", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
      relayPublicUrl: "https://node.egregorelabs.io",
    });
    await renderView(harness);
    await openPair();
    await screen.findByTestId("pair-modal-step1");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();
    const after = callsOf(harness.invoke, "devices_overview").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(callsOf(harness.invoke, "devices_overview").length).toBe(after);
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
    expect(await screen.findByTestId("machines-devices-deco")).toBeTruthy();

    cleanup();
    const onOpenDevices = vi.fn();
    render(<PeerLinksView ui={harness.ui} onBack={vi.fn()} onOpenDevices={onOpenDevices} />);
    await screen.findByTestId("nexus-links-lead");
    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    expect(onOpenDevices).toHaveBeenLastCalledWith();
    fireEvent.click(screen.getByRole("button", { name: "Remote access" }));
    expect(onOpenDevices).toHaveBeenLastCalledWith("reach");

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
    expect(await screen.findByTestId("devices-lead")).toBeTruthy();
  });

  it("opens the Access pages from surface params: page, device and enrollment ids, and the reach view", () => {
    expect(devicesPageFromParams({ view: "devices" })).toEqual({ kind: "devices" });
    expect(devicesPageFromParams({ view: "reach" })).toEqual({ kind: "reach" });
    expect(devicesPageFromParams({ view: "devices", page: "device", device: "dev_1" })).toEqual({
      kind: "device",
      deviceId: "dev_1",
    });
    expect(devicesPageFromParams({ view: "devices", page: "device" })).toEqual({ kind: "devices" });
    expect(devicesPageFromParams({ view: "devices", page: "confirm", enrollment: "denr_1" })).toEqual({
      kind: "confirm",
      enrollmentId: "denr_1",
    });
    for (const page of ["pair", "owner", "machine", "waiting", "signup", "passkey"] as const)
      expect(devicesPageFromParams({ view: "devices", page })).toEqual({ kind: page });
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

describe("Devices page route wording", () => {
  it("with proxy and no address, Remote access says no address yet, selects Tunnel, and nothing claims the relay", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "proxy", publicUrl: null, relayUrl: null },
    });
    await renderView(harness);
    expect(screen.getByTestId("devices-lead").textContent).not.toMatch(/relay/i);
    const panel = await openReach();
    const lead = screen.getByTestId("reach-lead");
    expect(lead.textContent).toContain("Tunnel: no address yet");
    expect(lead.textContent).toContain("workstation has no address phones can use yet.");
    expect(lead.textContent).not.toMatch(/relay/i);
    expect(lead.textContent).not.toContain("node.egregorelabs.io");
    expect(radio(panel, "proxy").checked).toBe(true);
    expect((within(panel).getByLabelText("HTTPS address") as HTMLInputElement).value).toBe("");
  });

  it("with direct and no publicUrl, says Your network only and selects None", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "direct", publicUrl: null, relayUrl: null },
    });
    await renderView(harness);
    expect(screen.getByTestId("devices-lead").textContent).toContain(
      "Your paired devices connect on your network only.",
    );
    const panel = await openReach();
    expect(screen.getByTestId("reach-lead").textContent).toContain("Your network only");
    expect(screen.getByTestId("reach-lead").textContent).not.toContain("node.egregorelabs.io");
    expect(radio(panel, "none").checked).toBe(true);
  });

  it("speaks of the relay only when the saved carrier is the relay", async () => {
    const harness = createHarness({
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    await renderView(harness);
    expect(screen.getByTestId("devices-lead").textContent).toContain(
      "Your paired devices connect through a relay. You can turn access off here.",
    );
    const panel = await openReach();
    expect(radio(panel, "egregore_relay").checked).toBe(true);
  });

  it("draws Manage access as a plain Lens button and Pair a device as the primary", async () => {
    const harness = createHarness();
    await renderView(harness);
    const manage = screen.getByTestId("devices-manage-access");
    expect(manage.classList.contains("lens-button")).toBe(true);
    expect(manage.getAttribute("data-lens-variant")).toBe("default");
    expect(screen.getByTestId("devices-pair-btn").getAttribute("data-lens-variant")).toBe("primary");
    fireEvent.click(manage);
    expect(await screen.findByTestId("devices-reach-panel")).toBeTruthy();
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
    expect(pairStep()).toBe("unsupported");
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

    fireEvent.click(within(modal).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("pair-device-modal")).toBeNull());

    // Waiting devices can still be approved, and devices removed.
    fireEvent.click(await screen.findByTestId("pending-claim-denr_waiting"));
    fireEvent.click(await screen.findByRole("button", { name: "Approve device" }));
    await waitFor(() => expect(callsOf(harness.invoke, "device_approve_enrollment")).toHaveLength(1));
    await screen.findByTestId("device-detail-dev_denr_waiting");
    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    fireEvent.click(await screen.findByTestId("paired-device-dev_iphone"));
    fireEvent.click(await screen.findByTestId("device-remove"));
    fireEvent.click(screen.getByTestId("device-confirm-removal"));
    await waitFor(() => expect(callsOf(harness.invoke, "device_revoke")).toHaveLength(1));
  });

  it("Pair behaves the same without the capability with no devices, even when remote access is off", async () => {
    const harness = createHarness({ pairingCapability: "missing", devices: [] });
    await renderView(harness);
    await screen.findByTestId("devices-empty");
    await openPair();
    expect(await screen.findByTestId("pair-modal-unsupported")).toBeTruthy();
    expect(pairStep()).toBe("unsupported");
    expect(callsOf(harness.invoke, "remote_access_update")).toHaveLength(0);
    expect(callsOf(harness.invoke, "device_issue_enrollment")).toHaveLength(0);
  });

  it("never shows or uses a per-node qrPayload.publicUrl when pairing is unsupported", async () => {
    const perNode = "https://workstation.node.egregorelabs.io";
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
      expect(document.body.textContent).not.toContain("workstation.node.egregorelabs.io");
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

it("in the rows of Settings remote access turns off with one press, and another way waits for Save", async () => {
  const harness = createHarness();
  render(<SettingsLookContext.Provider value={{ rows: {} }}>
    <DevicesRemoteAccessView ui={harness.ui} embedded onBack={vi.fn()} />
  </SettingsLookContext.Provider>);
  const toggle = await screen.findByRole("switch", { name: "Remote access" });
  const before = toggle.getAttribute("aria-checked") === "true";
  expect(screen.getByRole("button", { name: /Add a device/ })).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() => expect(harness.invoke.mock.calls.some(([, data]) => (data as { enabled?: boolean } | undefined)?.enabled === !before)).toBe(true));
});
