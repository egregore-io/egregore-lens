// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import {
  approveOwnerPhoneEnrollmentCommand,
  approvePendingDeviceCommand,
  DeviceApprovalRollbackError,
  isLocalGatewayUnavailableError,
  LOCAL_GATEWAY_NEEDED_MESSAGE,
  sanitizeReachError,
  saveRemoteAccessWayCommand,
} from "./machinesDevicesCommands";
import { useMachinesDevices } from "./useMachinesDevices";
import { DevicesStore, setDevicesStoreForTest } from "./devicesStore";
import { PeerLinksStore, setPeerLinksStoreForTest } from "./peerLinksStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeMockUi(
  invokeImpl: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const snap = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
    } as NexusSnapshot["status"],
    members: [],
    runtimes: [],
    threads: [],
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;
  const invoke = vi.fn(invokeImpl);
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
  } as unknown as NexusUi;
  return { ui, invoke };
}

describe("machinesDevicesCommands security invariants", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("approves a pending device and narrows its scopes cleanly on the happy path", async () => {
    const { ui, invoke } = makeMockUi(async (cmd) => {
      if (cmd === "device_approve_enrollment") {
        return { device: { deviceId: "dev_1", scopes: ["read", "message", "operate"] } };
      }
      if (cmd === "device_update_grants") return { ok: true };
      return {};
    });

    await approvePendingDeviceCommand(ui, "enr_1", "123456", ["read"]);
    expect(invoke.mock.calls.map(([c]) => c)).toEqual([
      "device_approve_enrollment",
      "device_update_grants",
    ]);
  });

  it("revokes the device and reports not let in when narrowing scopes fails", async () => {
    const { ui, invoke } = makeMockUi(async (cmd) => {
      if (cmd === "device_approve_enrollment") {
        return { device: { deviceId: "dev_2", scopes: ["read", "operate"] } };
      }
      if (cmd === "device_update_grants") {
        throw new Error("grant update rejected");
      }
      if (cmd === "device_revoke") return { ok: true };
      return {};
    });

    let caught: unknown = null;
    try {
      await approvePendingDeviceCommand(ui, "enr_2", "654321", ["read"]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DeviceApprovalRollbackError);
    const err = caught as DeviceApprovalRollbackError;
    expect(err.kind).toBe("rolled_back");
    expect(err.message).toMatch(/not let in/i);
    expect(err.message).toMatch(/has to ask again/i);
    expect(invoke.mock.calls.map(([c]) => c)).toEqual([
      "device_approve_enrollment",
      "device_update_grants",
      "device_revoke",
    ]);
  });

  it("treats approval without a deviceId as an error warning of wider rights and refreshes the devices list", async () => {
    const { ui, invoke } = makeMockUi(async (cmd) => {
      if (cmd === "device_approve_enrollment") {
        return { device: { scopes: ["read", "operate"] } };
      }
      return {};
    });

    const onChanged = vi.fn();
    window.addEventListener("lens:nexus-devices-changed", onChanged);
    let caught: unknown = null;
    try {
      await approvePendingDeviceCommand(ui, "enr_missing", "222333", ["read"]);
    } catch (err) {
      caught = err;
    } finally {
      window.removeEventListener("lens:nexus-devices-changed", onChanged);
    }

    expect(caught).toBeInstanceOf(DeviceApprovalRollbackError);
    const err = caught as DeviceApprovalRollbackError;
    expect(err.kind).toBe("missing_device_id");
    expect(err.message).toMatch(/wider rights/i);
    expect(err.message).toMatch(/Devices list/i);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.map(([c]) => c)).toEqual(["device_approve_enrollment"]);
  });

  it("reports that the device IS active with wider rights when both grants and revoke fail", async () => {
    const { ui, invoke } = makeMockUi(async (cmd) => {
      if (cmd === "device_approve_enrollment") {
        return { device: { deviceId: "dev_3", scopes: ["read", "operate"] } };
      }
      if (cmd === "device_update_grants") {
        throw new Error("grant update rejected");
      }
      if (cmd === "device_revoke") {
        throw new Error("network dropped");
      }
      return {};
    });

    let caught: unknown = null;
    try {
      await approvePendingDeviceCommand(ui, "enr_3", "111222", ["read"]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DeviceApprovalRollbackError);
    const err = caught as DeviceApprovalRollbackError;
    expect(err.kind).toBe("left_active_wider_rights");
    expect(err.deviceId).toBe("dev_3");
    expect(err.grantedScopes).toEqual(["read", "operate"]);
    expect(err.message).toMatch(/IS connected with wider rights/i);
    expect(err.message).toContain("operate");
    expect(invoke.mock.calls.map(([c]) => c)).toEqual([
      "device_approve_enrollment",
      "device_update_grants",
      "device_revoke",
    ]);
  });

  it("refuses Egregore relay without explicit relayConsentAccepted and honours enabled flag on none", async () => {
    const { ui, invoke } = makeMockUi(async () => ({ ok: true }));

    await expect(
      saveRemoteAccessWayCommand(ui, {
        way: "egregore_relay",
        address: "",
        relayConsentAccepted: false,
      }),
    ).rejects.toThrow(/understand what the Egregore relay sees/i);
    expect(invoke).not.toHaveBeenCalled();

    await saveRemoteAccessWayCommand(ui, {
      way: "egregore_relay",
      address: "",
      enabled: true,
      relayConsentAccepted: true,
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "remote_access_update",
      expect.objectContaining({
        enabled: true,
        carrierMode: "relay",
        relayConsentAccepted: true,
      }),
    );

    await saveRemoteAccessWayCommand(ui, {
      way: "none",
      address: "",
      enabled: false,
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "remote_access_update",
      expect.objectContaining({
        enabled: false,
        carrierMode: "direct",
        publicUrl: null,
        relayUrl: null,
      }),
    );
  });

  it("carries over phone owner sign-up with role owner and owner name", async () => {
    const { ui, invoke } = makeMockUi(async () => ({
      device: { deviceId: "dev_owner", role: "owner", label: "Phone" },
    }));

    await approveOwnerPhoneEnrollmentCommand(ui, "enr_owner", "998877", "Operator");
    expect(invoke).toHaveBeenCalledWith(
      "device_approve_enrollment",
      expect.objectContaining({
        enrollmentId: "enr_owner",
        confirmationCode: "998877",
        role: "owner",
        ownerName: "Operator",
      }),
    );
  });

  it("redacts invite codes, bearer tokens, and URL query tokens from mutation errors and notices", async () => {
    const secretToken = "Bearer superSecretTokenValue1234567890abcdef";
    const secretInvite = "inv_SuperSecretCode987654";
    const secretUrl = "https://relay.example.com/pair?token=topsecret999&code=abc";

    const sanitized = sanitizeReachError(
      new Error(`Rejected ${secretToken} for ${secretInvite} at ${secretUrl}`),
    );
    expect(sanitized).not.toContain("superSecretTokenValue");
    expect(sanitized).not.toContain("inv_SuperSecretCode");
    expect(sanitized).not.toContain("topsecret999");

    const rawConsent = sanitizeReachError(
      new Error("[relay_consent_required] explicit relayConsentAccepted=true is required to enable relay mode"),
    );
    expect(rawConsent).not.toContain("relay_consent_required");
    expect(rawConsent).not.toContain("relayConsentAccepted");
    expect(rawConsent).toMatch(/Egregore relay/i);

    const rawField = sanitizeReachError(
      new Error("[invalid_request] carrierMode=relay rejected for relayUrl"),
    );
    expect(rawField).not.toContain("invalid_request");
    expect(rawField).not.toContain("carrierMode");
    expect(rawField).not.toContain("relayUrl");

    const { ui } = makeMockUi(async (cmd) => {
      if (cmd === "link_accept") {
        throw new Error(`Invalid invite ${secretInvite} (${secretUrl}) ${secretToken}`);
      }
      if (cmd === "device_approve_enrollment") {
        return { device: { deviceId: "dev_9", scopes: ["agents:control"] } };
      }
      if (cmd === "device_update_grants" || cmd === "device_revoke") {
        throw new Error(`Failed with ${secretToken}`);
      }
      return {};
    });

    setDevicesStoreForTest(
      ui,
      new DevicesStore({
        readDevices: async () => ({
          overview: {
            nodeId: "n_1",
            keyEpoch: 1,
            signingFingerprint: "fp_1",
            publicKeySpkiB64: "pk",
            remoteAccess: {
              enabled: true,
              carrierMode: "direct",
              publicUrl: null,
              relayUrl: null,
              policyRevision: 1,
              updatedAt: 1,
            },
            devices: [],
            enrollments: [],
          },
          ownerAuth: null,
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
          fingerprint: "fp_1",
          localNexusVersion: "0.3.3",
          links: [],
          invites: [],
        }),
        readLinkDetail: async () => null,
        subscribeInvalidation: () => () => {},
      }),
    );

    let latest: ReturnType<typeof useMachinesDevices> | null = null;
    function Harness() {
      latest = useMachinesDevices(ui);
      return null;
    }

    await act(async () => {
      render(<Harness />);
      await Promise.resolve();
    });

    // The panel that holds the code gets the reason; nothing of it goes into the page's state.
    let reason: string | null = null;
    await act(async () => {
      reason = await latest!.actions.acceptInvite(secretInvite);
    });
    expect(reason).toContain("was not linked");
    expect(latest!.state.notice).toBeNull();
    for (const secret of ["inv_SuperSecretCode", "topsecret999", "superSecretTokenValue"]) expect(reason).not.toContain(secret);

    // Failed grants + failed revoke exposes removeDeviceId on notice
    await act(async () => {
      await latest!.actions.approveRequest("enr_9", "000111", ["read"]);
    });
    expect(latest!.state.notice?.tone).toBe("error");
    expect(latest!.state.notice?.removeDeviceId).toBe("dev_9");

    setDevicesStoreForTest(ui, null);
    setPeerLinksStoreForTest(ui, null);
  });

  it("maps local Gateway unavailability to a clear notice while keeping auth and wrong-source errors distinct", () => {
    const gatewayOff = new Error("Start the local Gateway to use this feature.");
    expect(isLocalGatewayUnavailableError(gatewayOff)).toBe(true);
    expect(sanitizeReachError(gatewayOff)).toBe(LOCAL_GATEWAY_NEEDED_MESSAGE);

    const legacyUnconfigured = new Error(
      "nexus gateway not configured — set LENS_NEXUS_GATEWAY_URL, run `nexus gateway start`",
    );
    expect(isLocalGatewayUnavailableError(legacyUnconfigured)).toBe(true);
    expect(sanitizeReachError(legacyUnconfigured)).toBe(LOCAL_GATEWAY_NEEDED_MESSAGE);
    expect(sanitizeReachError(legacyUnconfigured)).not.toContain("LENS_NEXUS_GATEWAY_URL");

    const auth401 = new Error("HTTP 401: not logged in");
    expect(isLocalGatewayUnavailableError(auth401)).toBe(false);
    expect(sanitizeReachError(auth401)).not.toBe(LOCAL_GATEWAY_NEEDED_MESSAGE);

    const forbidden = new Error(
      "PluginCommandError: [forbidden] owner device management requires a local human admin",
    );
    expect(isLocalGatewayUnavailableError(forbidden)).toBe(false);
    expect(sanitizeReachError(forbidden)).not.toBe(LOCAL_GATEWAY_NEEDED_MESSAGE);

    const wrongSource = new Error("link/thread gateway no longer matches the captured gateway");
    expect(isLocalGatewayUnavailableError(wrongSource)).toBe(false);
    expect(sanitizeReachError(wrongSource)).not.toBe(LOCAL_GATEWAY_NEEDED_MESSAGE);
  });
});
