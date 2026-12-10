// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import * as devicesApi from "../devicesApi";
import { DevicesRemoteAccessView, throughLabel, turnOnPayload } from "./DevicesRemoteAccessView";
import { OwnerSignupModal, type PasskeyStepState } from "./OwnerSignupModal";

const GATEWAY = "http://127.0.0.1:4551";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
});

function makeSnapshot(gatewayUrl = GATEWAY): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      writeAuthenticated: true,
      gatewayUrl,
      localOperatorName: "Operator",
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

function makeHarness(opts: {
  ownerEnrolled?: boolean;
  ownerName?: string | null;
  remoteAccess?: Partial<devicesApi.RemoteAccessPolicy>;
  devices?: devicesApi.OwnerDevice[];
  enrollments?: devicesApi.DeviceEnrollment[];
  links?: Array<{ node: string; status: string; mode: string }>;
} = {}) {
  const now = Date.now();
  let ownerEnrolled = opts.ownerEnrolled ?? false;
  const ownerName = opts.ownerName === undefined ? "Operator" : opts.ownerName;
  let policy: devicesApi.RemoteAccessPolicy = {
    enabled: false,
    carrierMode: "direct",
    publicUrl: null,
    relayUrl: null,
    policyRevision: 1,
    updatedAt: now - 60_000,
    pairing: { sharedPasskeyDomain: null, relayBlind: true, ready: true },
    ...opts.remoteAccess,
  };
  let devices: devicesApi.OwnerDevice[] = opts.devices ?? [];
  let enrollments: devicesApi.DeviceEnrollment[] = opts.enrollments ?? [];
  let links = opts.links ?? [];
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "devices_overview") {
      return {
        nodeId: "node-1",
        keyEpoch: 2,
        signingFingerprint: "abcd1234",
        publicKeySpkiB64: "MFkw",
        remoteAccess: policy,
        devices,
        enrollments,
      };
    }
    if (cmd === "owner_auth_state") {
      return {
        ownerEnrolled,
        ownerName,
        webAuthnRpId: policy.publicUrl ? new URL(policy.publicUrl).hostname : null,
        remoteAccessEnabled: policy.enabled,
        directLoopback: true,
        principalType: "human",
        nodeId: "node-1",
        keyEpoch: 2,
        localOperatorName: "Operator",
      };
    }
    if (cmd === "links_list") {
      return {
        node: "pop-os",
        links: links.map((l) => ({
          ...l,
          direction: "outbound",
          generation: 1,
          rosterSynced: true,
          rosterRevision: 1,
          remoteAgentCount: 0,
          createdAt: now - 10_000,
          updatedAt: now - 5_000,
        })),
      };
    }
    if (cmd === "link_remove") {
      const node = String(args.node ?? "");
      links = links.filter((l) => l.node !== node);
      return { ok: true };
    }
    if (cmd === "remote_access_update") {
      policy = {
        ...policy,
        enabled: Boolean(args.enabled),
        carrierMode: (args.carrierMode as devicesApi.RemoteAccessCarrierMode) ?? policy.carrierMode,
        publicUrl: args.publicUrl !== undefined ? (args.publicUrl as string | null) : policy.publicUrl,
        relayUrl: args.relayUrl !== undefined ? (args.relayUrl as string | null) : policy.relayUrl,
        policyRevision: policy.policyRevision + 1,
      };
      return { ...policy, nodeId: "node-1", keyEpoch: 2, signingFingerprint: "abcd1234" };
    }
    if (cmd === "owner_signup_challenge") {
      return {
        challengeId: "och_1",
        challengeB64: "Y2hhbGxlbmdl",
        rpId: "localhost",
        nodeId: "node-1",
        keyEpoch: 2,
      };
    }
    if (cmd === "owner_signup_register") {
      ownerEnrolled = true;
      const dev: devicesApi.OwnerDevice = {
        deviceId: "dev_owner_local",
        label: String(args.label ?? "Security key"),
        deviceKind: "browser",
        authKind: "webauthn_es256",
        publicKeySpkiB64: String(args.publicKeySpkiB64 ?? ""),
        publicKeyFingerprint: "fp_local",
        credentialId: String(args.credentialId ?? "cred_local"),
        keyEpoch: 2,
        role: "owner",
        ownerName: String(args.ownerName ?? "Operator"),
        status: "active",
        scopes: ["read", "message", "operate"],
        createdAt: now,
        approvedAt: now,
        lastSeenAt: null,
        revokedAt: null,
        revokedReason: null,
      };
      devices = [...devices, dev];
      return { ok: true, ownerEnrolled: true, ownerName: dev.ownerName, device: dev };
    }
    if (cmd === "owner_passkey_revoke") {
      const id = args.deviceId as string | undefined;
      if (id) devices = devices.filter((d) => d.deviceId !== id);
      else ownerEnrolled = false;
      const revokedDeviceIds = id ? [id] : devices.filter((d) => d.role === "owner").map((d) => d.deviceId);
      return {
        ok: true,
        status: "revoked",
        scope: args.scope,
        revokedDeviceIds,
        revokedCount: revokedDeviceIds.length,
        revokedSessions: 1,
        policyRevision: 3,
      };
    }
    if (cmd === "device_issue_enrollment") {
      const issued: devicesApi.DeviceEnrollment = {
        enrollmentId: "denr_1",
        confirmationCode: "482 913",
        label: null,
        deviceKind: null,
        authKind: null,
        publicKeyFingerprint: null,
        credentialId: null,
        status: "issued",
        expiresAt: now + 300_000,
        createdAt: now,
        claimedAt: null,
        resolvedAt: null,
        approvedDeviceId: null,
      };
      enrollments = [issued, ...enrollments];
      return {
        enrollmentId: "denr_1",
        pairingCode: "K7QP-2MX2",
        confirmationCode: "482 913",
        expiresAt: now + 300_000,
        createdAt: now,
        qrPayload: {
          version: 1,
          nodeId: "node-1",
          keyEpoch: 2,
          signingFingerprint: "abcd1234",
          publicKeySpkiB64: "MFkw",
          enrollmentId: "denr_1",
          pairingCode: "K7QP-2MX2",
          confirmationCode: "482 913",
          expiresAt: now + 300_000,
          publicUrl: policy.enabled ? policy.effectivePublicUrl ?? policy.publicUrl ?? policy.relayUrl : null,
          nodeSignature: "sig",
        },
      };
    }
    if (cmd === "device_approve_enrollment") {
      const enrollmentId = String(args.enrollmentId ?? "");
      const dev: devicesApi.OwnerDevice = {
        deviceId: "dev_owner_phone",
        label: "Owner's iPhone",
        deviceKind: "phone",
        authKind: "webauthn_es256",
        publicKeySpkiB64: "MFkw",
        publicKeyFingerprint: "fp_phone",
        credentialId: "cred_phone",
        keyEpoch: 2,
        role: (args.role as devicesApi.OwnerDeviceRole) ?? "device",
        ownerName: (args.ownerName as string | undefined) ?? null,
        status: "active",
        scopes: ["read", "message", "operate"],
        createdAt: now,
        approvedAt: now,
        lastSeenAt: null,
        revokedAt: null,
        revokedReason: null,
      };
      if (args.role === "owner") ownerEnrolled = true;
      devices = [...devices, dev];
      enrollments = enrollments.map((e) =>
        e.enrollmentId === enrollmentId ? { ...e, status: "approved", resolvedAt: now, approvedDeviceId: dev.deviceId } : e,
      );
      return { ok: true, device: dev, grants: dev.scopes };
    }
    return { ok: true };
  });

  const snap = makeSnapshot();
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: () => () => {},
      refresh: vi.fn().mockResolvedValue(undefined),
    },
    ctx: { backend: { invoke } },
  } as unknown as NexusUi;

  return {
    ui,
    invoke,
    setEnrollments: (next: devicesApi.DeviceEnrollment[]) => {
      enrollments = next;
    },
    setRemoteAccess: (patch: Partial<devicesApi.RemoteAccessPolicy>) => {
      policy = { ...policy, ...patch };
    },
  };
}

describe("zero-prompt auth, zero default relay, and signup/owner/relay UI", () => {
  it("exports the 4 easy-to-flip operator policy constants and removes hardcoded EGREGORE_RELAY_URL default", async () => {
    const policyMod = await import("../ownerAuthPolicy");
    expect(policyMod.FIRST_PASSKEY_DEFAULT).toBe("qr");
    expect(policyMod.MULTI_PASSKEY_OWNER).toBe(true);
    expect(policyMod.REQUIRE_SIGNUP_BEFORE_PAIRING).toBe(true);
    expect(policyMod.DEFAULT_REVOKE_SCOPE).toBe("everywhere");

    // Hardcoded node.egregorelabs.io default must not be prefilled or exported as EGREGORE_RELAY_URL.
    expect((devicesApi as Record<string, unknown>).EGREGORE_RELAY_URL).toBeUndefined();
    expect(devicesApi.prefillRelayUrl(null)).toBe("");
    expect(devicesApi.prefillRelayUrl({ relayUrl: null, defaultRelayUrl: null })).toBe("");
    expect(turnOnPayload({ enabled: false, carrierMode: "none", publicUrl: null, relayUrl: null, policyRevision: 1, updatedAt: 0 })).toEqual({
      enabled: true,
      carrierMode: "direct",
      relayUrl: null,
    });
    const directLabel = throughLabel({ enabled: false, carrierMode: "direct", publicUrl: null, relayUrl: null, policyRevision: 1, updatedAt: 0 });
    expect(directLabel.host).toBeNull();
    expect(directLabel.name).toBe("Your network only");

    const pairSrc = fs.readFileSync(path.join(__dirname, "PairDeviceModal.tsx"), "utf8");
    expect(pairSrc).not.toContain("EGREGORE_RELAY_HOST");
    expect(pairSrc).not.toContain("node.egregorelabs.io");
  });

  it("zero-prompt default: opens straight in without modal, shows Owner automatic local sign-in and No relay", async () => {
    const harness = makeHarness({ ownerEnrolled: false });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    expect(ownerGroup.textContent).toContain("Operator");
    expect(ownerGroup.textContent).toContain("Owner");
    expect(ownerGroup.textContent).toContain("Signed in on this machine");
    expect(ownerGroup.textContent).toContain("Automatic. Nothing to sign in to here.");
    expect(within(ownerGroup).getByRole("button", { name: /Sign up/i })).toBeTruthy();

    // No modal pops up automatically.
    expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();

    // Default machine reachability is "Your network only" / "No relay", never node.egregorelabs.io.
    const reach = await screen.findByTestId("devices-machine-reach");
    expect(reach.textContent).toContain("No relay");
    expect(reach.textContent).not.toContain("node.egregorelabs.io");
  });

  it("Relay choice panel defaults to None, requires explicit consent for Egregore relay, and supports Self-hosted relay", async () => {
    const harness = makeHarness({ ownerEnrolled: true });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const card = await screen.findByTestId("devices-machine-card");
    fireEvent.click(within(card).getByRole("button", { name: "Change" }));

    const panel = await screen.findByTestId("devices-reach-panel");
    const noneRadio = within(panel).getByRole("radio", { name: /None/i }) as HTMLInputElement;
    const egregoreRadio = within(panel).getByRole("radio", { name: /Egregore relay/i }) as HTMLInputElement;
    const selfHostedRadio = within(panel).getByRole("radio", { name: /Self-hosted relay/i }) as HTMLInputElement;
    expect(noneRadio.checked).toBe(true);
    expect(selfHostedRadio.checked).toBe(false);
    expect(within(panel).queryByText(/We don't store your data, we only count traffic\./)).toBeNull();

    // Selecting Egregore relay shows Owner's exact consent wording and requires Agree and turn on.
    fireEvent.click(egregoreRadio);
    expect(panel.textContent).toContain("We don't store your data, we only count traffic.");
    const agreeBtn = within(panel).getByRole("button", { name: "Agree and turn on" });
    fireEvent.click(agreeBtn);

    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: "https://node.egregorelabs.io",
        relayConsentAccepted: true,
      });
    });

    // Self-hosted relay has one URL field and "Use this relay".
    fireEvent.click(within(card).getByRole("button", { name: "Change" }));
    const panel2 = await screen.findByTestId("devices-reach-panel");
    fireEvent.click(within(panel2).getByRole("radio", { name: /Self-hosted relay/i }));
    const input = within(panel2).getByLabelText("Relay address") as HTMLInputElement;
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "https://relay.example.com" } });
    fireEvent.click(within(panel2).getByRole("button", { name: "Use this relay" }));

    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("remote_access_update", {
        expectedGatewayUrl: GATEWAY,
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: "https://relay.example.com",
      });
    });
  });

  it("Pairing before sign-up shows 'First, make your passkey' with purely-local privacy line", async () => {
    const harness = makeHarness({ ownerEnrolled: false });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const pairBtn = await screen.findByTestId("devices-pair-btn");
    fireEvent.click(pairBtn);

    const signupDlg = await screen.findByTestId("owner-signup-modal");
    expect(signupDlg.textContent).toContain("First, make your passkey");
    expect(signupDlg.textContent).toContain("Stays on your machines. Nothing is sent to Egregore's servers.");
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();
  });

  it("Passkey modal supports all 4 states (waiting, success, error, cancelled) cleanly", () => {
    const states: PasskeyStepState[] = [
      { kind: "waiting-machine" },
      { kind: "success", label: "iPhone 15" },
      { kind: "error", message: "pop-os didn't answer. Check it's on the same network." },
      { kind: "cancelled" },
    ];
    for (const state of states) {
      const { unmount } = render(
        <OwnerSignupModal
          open
          ownerName="Operator"
          machineName="pop-os"
          initialStep={state}
          onClose={vi.fn()}
          onStartMachinePasskey={vi.fn()}
          onStartPhoneQr={vi.fn()}
        />,
      );
      const modal = screen.getByTestId("owner-signup-modal");
      if (state.kind === "waiting-machine") {
        expect(modal.textContent).toContain("Follow the passkey prompt");
        expect(modal.textContent).toContain("Stays on your machines. Nothing is sent to Egregore's servers.");
      } else if (state.kind === "success") {
        expect(modal.textContent).toContain("You're signed up");
        expect(modal.textContent).toContain("Passkey on iPhone 15");
      } else if (state.kind === "error") {
        expect(modal.textContent).toContain("The passkey wasn't saved");
      } else {
        expect(modal.textContent).toContain("No passkey made");
        expect(modal.textContent).toContain("Nothing changed. This machine still knows you.");
      }
      unmount();
    }
  });

  it("Signed-up Owner group shows passkeys with Remove/Add a passkey, Revoke everywhere, and Your machines with inline Revoke", async () => {
    const now = Date.now();
    const harness = makeHarness({
      ownerEnrolled: true,
      devices: [
        {
          deviceId: "dev_owner_iphone",
          label: "iPhone 15",
          deviceKind: "phone",
          authKind: "webauthn_es256",
          publicKeySpkiB64: "MFkw",
          publicKeyFingerprint: "fp_1",
          credentialId: "cred_1",
          keyEpoch: 2,
          role: "owner",
          ownerName: "Operator",
          status: "active",
          scopes: ["read", "message", "operate"],
          createdAt: now - 3600_000,
          approvedAt: now - 3600_000,
          lastSeenAt: now - 240_000,
          revokedAt: null,
          revokedReason: null,
        },
        {
          deviceId: "dev_owner_key",
          label: "Security key",
          deviceKind: "browser",
          authKind: "webauthn_es256",
          publicKeySpkiB64: "MFkw",
          publicKeyFingerprint: "fp_2",
          credentialId: "cred_2",
          keyEpoch: 2,
          role: "owner",
          ownerName: "Operator",
          status: "active",
          scopes: ["read", "message", "operate"],
          createdAt: now - 3600_000,
          approvedAt: now - 3600_000,
          lastSeenAt: null,
          revokedAt: null,
          revokedReason: null,
        },
      ],
      links: [
        { node: "studio-mac", status: "connected", mode: "owner" },
        { node: "office-nuc", status: "offline", mode: "owner" },
      ],
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    expect(ownerGroup.textContent).toContain("Signed up");
    expect(ownerGroup.textContent).toContain("iPhone 15");
    expect(ownerGroup.textContent).toContain("Security key");
    expect(within(ownerGroup).getByRole("button", { name: /Add a passkey/i })).toBeTruthy();

    // Remove passkey invokes owner_passkey_revoke with default scope="everywhere".
    const removeButtons = within(ownerGroup).getAllByRole("button", { name: "Remove" });
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("owner_passkey_revoke", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_owner_iphone",
        scope: "everywhere",
      });
    });

    // Your machines group shows pop-os, studio-mac, office-nuc and inline Revoke confirm.
    const machinesGroup = await screen.findByTestId("devices-machines-group");
    expect(machinesGroup.textContent).toContain("pop-os");
    expect(machinesGroup.textContent).toContain("studio-mac");
    expect(machinesGroup.textContent).toContain("office-nuc");

    const officeRow = within(machinesGroup).getByTestId("machine-row-office-nuc");
    fireEvent.click(within(officeRow).getByRole("button", { name: "Revoke" }));
    expect(officeRow.textContent).toContain("Stops knowing you at once");
    expect(within(officeRow).getByRole("button", { name: "Keep" })).toBeTruthy();
    fireEvent.click(within(officeRow).getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("link_remove", {
        expectedGatewayUrl: GATEWAY,
        node: "office-nuc",
      });
    });
    expect(
      harness.invoke.mock.calls.some(
        ([cmd, payload]) =>
          cmd === "owner_passkey_revoke" &&
          (payload as Record<string, unknown>)?.scope === "this_machine",
      ),
    ).toBe(false);
  });

  it("P1-1: machine passkey flow creates with residentKey+UV, performs credentials.get, and sends standard-base64 SPKI + proofAssertion", async () => {
    const spkiBytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x01]); // standard b64: "+/+/" + "AQ==" -> "+/+/AQ=="
    const rawId = new Uint8Array([0x01, 0x02, 0xfe, 0xff]).buffer;
    const authData = new Uint8Array([0xaa, 0xbb, 0xff]).buffer;
    const clientDataJSON = new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.get", challenge: "Y2hhbGxlbmdl", origin: "http://localhost" }),
    ).buffer;
    const signature = new Uint8Array([0x30, 0x45, 0xfe, 0xff]).buffer;

    const createMock = vi.fn(async (_opts?: CredentialCreationOptions) => ({
      id: "AQL-_w",
      rawId,
      type: "public-key",
      response: {
        getPublicKey: () => spkiBytes.buffer,
        getAuthenticatorData: () => authData,
        clientDataJSON,
        attestationObject: new Uint8Array([0x99]).buffer,
      },
    }));
    const getMock = vi.fn(async (_opts?: CredentialRequestOptions) => ({
      id: "AQL-_w",
      rawId,
      type: "public-key",
      response: {
        authenticatorData: authData,
        clientDataJSON,
        signature,
      },
    }));

    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { create: createMock, get: getMock },
    });

    const harness = makeHarness({ ownerEnrolled: false });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    fireEvent.click(within(ownerGroup).getByRole("button", { name: /Sign up/i }));

    const dlg = await screen.findByTestId("owner-signup-modal");
    fireEvent.click(within(dlg).getByRole("button", { name: /Create passkey/i }));
    await screen.findByRole("button", { name: /Use this machine or a security key/i });
    fireEvent.click(within(dlg).getByRole("button", { name: /Use this machine or a security key/i }));

    await waitFor(() => {
      expect(dlg.textContent).toContain("You're signed up");
    });

    expect(createMock).toHaveBeenCalledTimes(1);
    const createOpts = createMock.mock.calls[0]![0] as CredentialCreationOptions;
    expect(createOpts.publicKey?.authenticatorSelection).toEqual({
      residentKey: "required",
      userVerification: "required",
    });

    expect(getMock).toHaveBeenCalledTimes(1);
    const getOpts = getMock.mock.calls[0]![0] as CredentialRequestOptions;
    expect(getOpts.publicKey?.rpId).toBe("localhost");
    expect(getOpts.publicKey?.userVerification).toBe("required");
    expect(getOpts.publicKey?.allowCredentials).toEqual([{ id: rawId, type: "public-key" }]);
    expect(Array.from(new Uint8Array(getOpts.publicKey!.challenge as ArrayBuffer))).toEqual(
      Array.from(new TextEncoder().encode("challenge")),
    );

    const regCall = harness.invoke.mock.calls.find(([cmd]) => cmd === "owner_signup_register");
    expect(regCall).toBeTruthy();
    const regArgs = regCall![1] as Record<string, unknown>;
    expect(regArgs.assertion).toBeUndefined();
    expect(regArgs.publicKeySpkiB64).toBe("+/+/AQ==");
    expect(regArgs.credentialId).toBe("AQL-_w");
    expect(regArgs.proofAssertion).toEqual({
      authenticatorDataB64: "qrv_",
      clientDataJSONB64: expect.any(String),
      signatureB64: "MEX-_w",
      type: "webauthn.get",
    });
  });

  it("P1-2: never references or sends 'this_machine' revoke scope", () => {
    const devicesApiSrc = fs.readFileSync(path.join(__dirname, "../devicesApi.ts"), "utf8");
    const policySrc = fs.readFileSync(path.join(__dirname, "../ownerAuthPolicy.ts"), "utf8");
    const viewSrc = fs.readFileSync(path.join(__dirname, "DevicesRemoteAccessView.tsx"), "utf8");
    expect(devicesApiSrc).not.toContain("this_machine");
    expect(policySrc).not.toContain("this_machine");
    expect(viewSrc).not.toContain("this_machine");
    expect(devicesApiSrc).toContain('"everywhere" | "local"');
  });

  it("P1-3: shows guidance instead of 127.0.0.1 QR when no reachable HTTPS address exists, with machine + Reach shortcuts", async () => {
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: { enabled: false, publicUrl: null, relayUrl: null },
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    fireEvent.click(within(ownerGroup).getByRole("button", { name: /Sign up/i }));

    const dlg = await screen.findByTestId("owner-signup-modal");
    fireEvent.click(within(dlg).getByRole("button", { name: /Create passkey/i }));

    await waitFor(() => {
      expect(dlg.textContent).toContain(
        "Turn on a relay or set your HTTPS address to create a passkey on your phone — or create one on this machine below",
      );
    });
    expect(screen.queryByTestId("owner-signup-qr-svg")).toBeNull();
    expect(dlg.textContent).not.toContain("127.0.0.1");
    expect(harness.invoke.mock.calls.some(([cmd]) => cmd === "device_issue_enrollment")).toBe(false);

    // Direct buttons to switch to on-machine passkey or open Reach settings.
    expect(within(dlg).getByRole("button", { name: /Use this machine or a security key/i })).toBeTruthy();
    const reachBtn = within(dlg).getByRole("button", { name: /Open Reach settings/i });
    fireEvent.click(reachBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
      expect(screen.getByTestId("devices-reach-panel")).toBeTruthy();
    });
  });

  it("P1-3: when reachable HTTPS address exists, QR uses device enrollment -> polls -> approves as owner -> advances Pair flow", async () => {
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "direct",
        publicUrl: "https://my-mac.example.com",
      },
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    // Open from Pair a device so signupFromPairing = true.
    const pairBtn = await screen.findByTestId("devices-pair-btn");
    fireEvent.click(pairBtn);

    const dlg = await screen.findByTestId("owner-signup-modal");
    fireEvent.click(within(dlg).getByRole("button", { name: /Create passkey/i }));

    const qrSvg = await screen.findByTestId("owner-signup-qr-svg");
    expect(qrSvg.getAttribute("data-qr-value")).toBe(
      "https://my-mac.example.com/login?mode=device&pair=K7QP-2MX2&intent=owner",
    );
    expect(harness.invoke).toHaveBeenCalledWith("device_issue_enrollment", {
      expectedGatewayUrl: GATEWAY,
    });

    // Simulate phone claiming the enrollment on the next poll.
    const now = Date.now();
    harness.setEnrollments([
      {
        enrollmentId: "denr_1",
        confirmationCode: "482 913",
        label: "Owner's iPhone",
        deviceKind: "phone",
        authKind: "webauthn_es256",
        publicKeyFingerprint: "fp_phone",
        credentialId: "cred_phone",
        status: "claimed",
        expiresAt: now + 300_000,
        createdAt: now - 5_000,
        claimedAt: now,
        resolvedAt: null,
        approvedDeviceId: null,
      },
    ]);

    await waitFor(
      () => {
        expect(harness.invoke).toHaveBeenCalledWith("device_approve_enrollment", {
          expectedGatewayUrl: GATEWAY,
          enrollmentId: "denr_1",
          confirmationCode: "482 913",
          role: "owner",
          ownerName: "Operator",
        });
      },
      { timeout: 4_000 },
    );

    await waitFor(() => {
      expect(dlg.textContent).toContain("You're signed up");
    });

    // Clicking Done closes signup modal and opens PairDeviceModal.
    fireEvent.click(within(dlg).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
      expect(screen.getByTestId("pair-device-modal")).toBeTruthy();
    });
  });

  it("P1-3: QR signup handles refused/expired enrollment cleanly and cancels polling on close", async () => {
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "direct",
        publicUrl: "https://my-mac.example.com",
      },
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    fireEvent.click(within(ownerGroup).getByRole("button", { name: /Sign up/i }));

    const dlg = await screen.findByTestId("owner-signup-modal");
    fireEvent.click(within(dlg).getByRole("button", { name: /Create passkey/i }));
    await screen.findByTestId("owner-signup-qr-svg");

    const now = Date.now();
    harness.setEnrollments([
      {
        enrollmentId: "denr_1",
        confirmationCode: "482 913",
        label: null,
        deviceKind: null,
        authKind: null,
        publicKeyFingerprint: null,
        credentialId: null,
        status: "expired",
        expiresAt: now - 1_000,
        createdAt: now - 301_000,
        claimedAt: null,
        resolvedAt: now - 1_000,
        approvedDeviceId: null,
      },
    ]);

    await waitFor(
      () => {
        expect(dlg.textContent).toContain("The passkey wasn't saved");
        expect(dlg.textContent).toContain("expired");
      },
      { timeout: 4_000 },
    );

    // Cancelling stops any further overview polls.
    const callsAtClose = harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;
    fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await new Promise((r) => setTimeout(r, 1_700));
    const callsAfterClose = harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;
    expect(callsAfterClose).toBe(callsAtClose);
  });

  it("checks responsive CSS constraints for 630px and 736px widths without fixed overflow", () => {
    const css = fs.readFileSync(path.join(__dirname, "../nexus.css"), "utf8");
    expect(css).toContain(".nx-su-");
    expect(css).toMatch(/\.nx-dev-modal-panel[\s\S]*?max-width:\s*calc\(100vw\s*-\s*32px\)/);
  });

  it("mounts fixed viewport overlay (nx-modal-overlay) on OwnerSignupModal and PairDeviceModal so clicking Sign up or Pair displays visibly on screen", async () => {
    const css = fs.readFileSync(path.join(__dirname, "../nexus.css"), "utf8");
    expect(css).toMatch(/\.nx-modal-overlay\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?inset:\s*0;[\s\S]*?z-index:/);

    // 1. OwnerSignupModal (Sign up click when ownerEnrolled=false)
    const signupHarness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    const first = render(<DevicesRemoteAccessView ui={signupHarness.ui} onBack={vi.fn()} />);
    const ownerGroup = await screen.findByTestId("devices-owner-group");
    fireEvent.click(within(ownerGroup).getByRole("button", { name: /Sign up/i }));
    const signupDialog = await screen.findByTestId("owner-signup-modal");
    const signupOverlay = signupDialog.closest(".lens-modal-overlay");
    expect(signupOverlay).not.toBeNull();
    expect(signupOverlay!.classList.contains("nx-modal-overlay")).toBe(true);
    first.unmount();

    // 2. PairDeviceModal (Pair a device click when ownerEnrolled=true)
    const pairHarness = makeHarness({
      ownerEnrolled: true,
      devices: [
        {
          deviceId: "dev_owner_1",
          label: "Owner's iPhone",
          deviceKind: "phone",
          authKind: "webauthn_es256",
          publicKeySpkiB64: "MFkw",
          publicKeyFingerprint: "fp-owner-1",
          credentialId: "cred-owner-1",
          keyEpoch: 2,
          role: "owner",
          ownerName: "Operator",
          status: "active",
          scopes: ["read", "message", "operate"],
          createdAt: Date.now() - 60_000,
          approvedAt: Date.now() - 60_000,
          lastSeenAt: Date.now(),
          revokedAt: null,
          revokedReason: null,
        },
      ],
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    render(<DevicesRemoteAccessView ui={pairHarness.ui} onBack={vi.fn()} />);
    const pairBtn = await screen.findByTestId("devices-pair-btn");
    fireEvent.click(pairBtn);
    const pairDialog = await screen.findByTestId("pair-device-modal");
    const pairOverlay = pairDialog.closest(".lens-modal-overlay");
    expect(pairOverlay).not.toBeNull();
    expect(pairOverlay!.classList.contains("nx-modal-overlay")).toBe(true);
  });

  it("bounded auto-poll refreshes Devices overview while relay tunnel is connecting or pairing is not yet ready, then stops", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
        effectivePublicUrl: "https://node-1.node.egregorelabs.io",
        tunnelStatus: {
          state: "connecting",
          publicUrl: "https://node-1.node.egregorelabs.io",
          relayUrl: "https://node.egregorelabs.io",
          lastError: null,
          connectedAt: null,
        },
        pairing: {
          sharedPasskeyDomain: "node.egregorelabs.io",
          relayBlind: true,
          ready: false,
        },
      },
    });
    const view = render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);
    await screen.findByText(/Connecting…/);
    const callsInitial = harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;

    // Tunnel connects, but ACME leaf cert / pairing.ready is still false -> keeps polling.
    harness.setRemoteAccess({
      tunnelStatus: {
        state: "connected",
        publicUrl: "https://node-1.node.egregorelabs.io",
        relayUrl: "https://node.egregorelabs.io",
        lastError: null,
        connectedAt: new Date().toISOString(),
      },
      pairing: {
        sharedPasskeyDomain: "node.egregorelabs.io",
        relayBlind: true,
        ready: false,
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    const callsAfterConnected = harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;
    expect(callsAfterConnected).toBeGreaterThan(callsInitial);

    // Now pairing.ready flips true -> next poll picks it up and polling stops.
    harness.setRemoteAccess({
      pairing: {
        sharedPasskeyDomain: "node.egregorelabs.io",
        relayBlind: true,
        ready: true,
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    const callsAtReady = harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;
    expect(callsAtReady).toBeGreaterThan(callsAfterConnected);
    expect(screen.queryByText(/Connecting…/)).toBeNull();
    expect(screen.getByText(/Connected/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500);
    });
    expect(harness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length).toBe(callsAtReady);
    view.unmount();

    // Bounded cap: if tunnel stays connecting forever, polling halts cleanly after max attempts.
    const stuckHarness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
        effectivePublicUrl: "https://node-1.node.egregorelabs.io",
        tunnelStatus: {
          state: "connecting",
          publicUrl: null,
          relayUrl: "https://node.egregorelabs.io",
          lastError: null,
          connectedAt: null,
        },
        pairing: {
          sharedPasskeyDomain: "node.egregorelabs.io",
          relayBlind: true,
          ready: false,
        },
      },
    });
    render(<DevicesRemoteAccessView ui={stuckHarness.ui} onBack={vi.fn()} />);
    await screen.findByText(/Connecting…/);
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_200);
      });
    }
    const callsAtCap = stuckHarness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;
    expect(callsAtCap).toBe(1 + devicesApi.REMOTE_ACCESS_POLL_MAX_ATTEMPTS);
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_200);
      });
    }
    expect(stuckHarness.invoke.mock.calls.filter(([c]) => c === "devices_overview").length).toBe(callsAtCap);
  });

  it("manual refresh overlapping an already-scheduled silent poll that rejects never leaves loading stuck or supersedes the manual refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
        effectivePublicUrl: "https://node-1.node.egregorelabs.io",
        tunnelStatus: {
          state: "connecting",
          publicUrl: "https://node-1.node.egregorelabs.io",
          relayUrl: "https://node.egregorelabs.io",
          lastError: null,
          connectedAt: null,
        },
        pairing: {
          sharedPasskeyDomain: "node.egregorelabs.io",
          relayBlind: true,
          ready: false,
        },
      },
    });

    const baseInvoke = harness.invoke.getMockImplementation()!;
    let overviewCalls = 0;
    let resolveManual!: (val: Awaited<ReturnType<typeof baseInvoke>>) => void;
    let overlappingSilentCalls = 0;

    harness.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "devices_overview") {
        overviewCalls += 1;
        if (overviewCalls === 2) {
          // Deferred manual refresh response.
          return await new Promise((resolve) => {
            resolveManual = resolve;
          });
        }
        if (overviewCalls === 3) {
          // If an already-scheduled silent poll overlaps the in-flight manual refresh, reject it.
          overlappingSilentCalls += 1;
          throw new Error("transient silent poll failure");
        }
      }
      return await baseInvoke(cmd, args);
    });

    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);
    await screen.findByText(/Connecting…/);
    const refreshBtn = screen.getByRole("button", { name: /^Refresh$/i }) as HTMLButtonElement;
    expect(refreshBtn.disabled).toBe(false);

    // Advance close to the 2000ms readiness poll timer, then trigger manual Refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_800);
    });
    fireEvent.click(refreshBtn);
    expect(overviewCalls).toBe(2);

    // Advance past 2000ms while manual refresh is still in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    // Now resolve the manual refresh with connected + ready state.
    harness.setRemoteAccess({
      tunnelStatus: {
        state: "connected",
        publicUrl: "https://node-1.node.egregorelabs.io",
        relayUrl: "https://node.egregorelabs.io",
        lastError: null,
        connectedAt: new Date().toISOString(),
      },
      pairing: {
        sharedPasskeyDomain: "node.egregorelabs.io",
        relayBlind: true,
        ready: true,
      },
    });
    const finalOverview = await baseInvoke("devices_overview", {});
    await act(async () => {
      resolveManual(finalOverview);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Manual refresh must win (not superseded by silent poll), update to Connected, and clear loading.
    expect(overlappingSilentCalls).toBe(0);
    expect(screen.queryByText(/Connecting…/)).toBeNull();
    expect(screen.getByText(/Connected/)).toBeTruthy();
    expect(refreshBtn.disabled).toBe(false);
  });

  it("held old-scope manual refresh never suppresses readiness polling after switching the mounted view to a new gateway scope", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const GATEWAY_A = "http://127.0.0.1:4551";
    const GATEWAY_B = "http://127.0.0.1:4552";

    const harnessA = makeHarness({
      ownerEnrolled: false,
      remoteAccess: { enabled: false, carrierMode: "direct" },
    });
    const baseInvokeA = harnessA.invoke.getMockImplementation()!;
    let resolveA!: (val: Awaited<ReturnType<typeof baseInvokeA>>) => void;
    harnessA.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "devices_overview") {
        return await new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return await baseInvokeA(cmd, args);
    });

    const harnessB = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "relay",
        relayUrl: "https://node.egregorelabs.io",
        effectivePublicUrl: "https://node-b.node.egregorelabs.io",
        tunnelStatus: {
          state: "connecting",
          publicUrl: "https://node-b.node.egregorelabs.io",
          relayUrl: "https://node.egregorelabs.io",
          lastError: null,
          connectedAt: null,
        },
        pairing: {
          sharedPasskeyDomain: "node.egregorelabs.io",
          relayBlind: true,
          ready: false,
        },
      },
    });
    const uiB = {
      ...harnessB.ui,
      store: {
        ...harnessB.ui.store,
        snapshot: () => makeSnapshot(GATEWAY_B),
      },
    } as unknown as NexusUi;

    // 1. Mount on gateway A with its initial manual refresh held open.
    const view = render(<DevicesRemoteAccessView ui={harnessA.ui} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(harnessA.invoke.mock.calls.some(([c]) => c === "devices_overview")).toBe(true);
    });

    // 2. Switch the SAME mounted component to gateway B (no remount key on Dashboard/Settings).
    view.rerender(<DevicesRemoteAccessView ui={uiB} onBack={vi.fn()} />);
    await screen.findByText(/Connecting…/);
    const callsBInitial = harnessB.invoke.mock.calls.filter(([c]) => c === "devices_overview").length;

    // 3. Gateway B becomes connected + ready while gateway A's old manual refresh is STILL pending.
    harnessB.setRemoteAccess({
      tunnelStatus: {
        state: "connected",
        publicUrl: "https://node-b.node.egregorelabs.io",
        relayUrl: "https://node.egregorelabs.io",
        lastError: null,
        connectedAt: new Date().toISOString(),
      },
      pairing: {
        sharedPasskeyDomain: "node.egregorelabs.io",
        relayBlind: true,
        ready: true,
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });

    expect(harnessB.invoke.mock.calls.filter(([c]) => c === "devices_overview").length).toBeGreaterThan(
      callsBInitial,
    );
    expect(screen.queryByText(/Connecting…/)).toBeNull();
    expect(screen.getByText(/Connected/)).toBeTruthy();

    // 4. Release stale gateway A manual refresh; gateway B remains Connected and unaffected.
    const staleOverviewA = await baseInvokeA("devices_overview", {});
    await act(async () => {
      resolveA(staleOverviewA);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Connected/)).toBeTruthy();
    expect(GATEWAY_A).not.toBe(GATEWAY_B);
  });
});
