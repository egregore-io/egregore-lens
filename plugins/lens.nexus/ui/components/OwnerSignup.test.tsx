// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import * as devicesApi from "../devicesApi";
import { DevicesRemoteAccessView, throughLabel, turnOnPayload } from "./DevicesRemoteAccessView";
import { OwnerSignupPage, type PasskeyStepState } from "./OwnerSignupModal";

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
      localOperatorName: "Principal One",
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
  const ownerName = opts.ownerName === undefined ? "Principal One" : opts.ownerName;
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
        localOperatorName: "Principal One",
      };
    }
    if (cmd === "links_list") {
      return {
        node: "workstation",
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
        ownerName: String(args.ownerName ?? "Principal One"),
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
        label: "Principal's iPhone",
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

  it("zero-prompt default: opens straight in without a prompt, shows Owner signed in on this machine and no relay", async () => {
    const harness = makeHarness({ ownerEnrolled: false });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const ownerGroup = await screen.findByTestId("devices-owner-group");
    expect(ownerGroup.textContent).toContain("Principal One");
    expect(ownerGroup.textContent).toContain("Owner");
    await waitFor(() => expect(ownerGroup.textContent).toContain("Signed in on workstation"));
    expect(within(ownerGroup).getByTestId("devices-add-passkey").textContent).toContain("Create your passkey");

    // No passkey page opens by itself.
    expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();

    // The default route is off / your network only, never node.egregorelabs.io.
    const lead = await screen.findByTestId("devices-lead");
    expect(lead.textContent).not.toContain("node.egregorelabs.io");
    fireEvent.click(within(lead).getByRole("button", { name: "Manage access" }));
    const panel = await screen.findByTestId("devices-reach-panel");
    expect(
      (within(within(panel).getByTestId("reach-option-none")).getByRole("radio") as HTMLInputElement).checked,
    ).toBe(true);

    // Owner identity: signed in here, automatically.
    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
    fireEvent.click(await screen.findByTestId("devices-owner-row"));
    const passkeys = await screen.findByTestId("devices-owner-passkeys");
    expect(passkeys.textContent).toContain("Signed in on this machine");
    expect(passkeys.textContent).toContain("Automatic. Nothing to sign in to here.");
  });

  it("Remote access defaults to None, shows the consent wording for Egregore relay, and supports Self-hosted relay", async () => {
    const harness = makeHarness({ ownerEnrolled: true });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} initialPage={{ kind: "reach" }} />);

    const panel = await screen.findByTestId("devices-reach-panel");
    const pick = (option: string) =>
      within(within(panel).getByTestId(`reach-option-${option}`)).getByRole("radio") as HTMLInputElement;
    expect(pick("none").checked).toBe(true);
    expect(pick("self_hosted_relay").checked).toBe(false);
    expect(within(panel).queryByText(/We don't store your data, we only count traffic\./)).toBeNull();

    // Egregore relay shows Operator's exact consent wording; applying it sends the consent.
    fireEvent.click(pick("egregore_relay"));
    expect(panel.textContent).toContain("We don't store your data, we only count traffic.");
    fireEvent.click(within(within(panel).getByTestId("ra-switch")).getByRole("checkbox"));
    fireEvent.click(within(panel).getByRole("button", { name: "Apply changes" }));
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

    // Self-hosted relay has one HTTPS address field.
    const panel2 = await screen.findByTestId("devices-reach-panel");
    await waitFor(() =>
      expect(
        (within(within(panel2).getByTestId("reach-option-egregore_relay")).getByRole("radio") as HTMLInputElement).checked,
      ).toBe(true),
    );
    fireEvent.click(within(within(panel2).getByTestId("reach-option-self_hosted_relay")).getByRole("radio"));
    const input = within(panel2).getByLabelText("HTTPS address") as HTMLInputElement;
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "https://relay.example.com" } });
    fireEvent.click(within(panel2).getByRole("button", { name: "Apply changes" }));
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

  it("Pairing before sign-up opens Create your passkey first, with the purely-local privacy line", async () => {
    const harness = makeHarness({ ownerEnrolled: false });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    const pairBtn = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);

    const signup = await screen.findByTestId("owner-signup-modal");
    expect(within(signup).getByRole("heading", { name: "Create your passkey" })).toBeTruthy();
    expect(signup.textContent).toContain("Before you pair a device, choose where to keep the passkey for workstation.");
    expect(signup.textContent).toContain("You can keep using this machine without signing up.");
    expect(signup.textContent).toContain("Stays on your machines. Nothing is sent to Egregore's servers.");
    // Operator's policy: the phone QR is offered first.
    expect((within(signup).getByRole("radio", { name: /Use your phone/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId("pair-device-modal")).toBeNull();
  });

  it("Create your passkey shows every outcome (waiting, success, error, cancelled) cleanly", () => {
    const states: PasskeyStepState[] = [
      { kind: "waiting-machine" },
      { kind: "success", label: "iPhone 15" },
      { kind: "error", message: "workstation didn't answer. Check it's on the same network." },
      { kind: "cancelled" },
    ];
    for (const state of states) {
      const onDone = vi.fn();
      const { unmount } = render(
        <OwnerSignupPage
          ownerName="Principal One"
          machineName="workstation"
          step={state}
          onCancel={vi.fn()}
          onDone={onDone}
          onStartMachinePasskey={vi.fn()}
          onStartPhoneQr={vi.fn()}
        />,
      );
      const page = screen.getByTestId("owner-signup-modal");
      expect(page.getAttribute("data-step")).toBe(state.kind);
      if (state.kind === "waiting-machine") {
        expect(page.textContent).toContain("Follow the passkey prompt");
        expect(page.textContent).toContain("Stays on your machines. Nothing is sent to Egregore's servers.");
        expect((within(page).getByTestId("owner-signup-create") as HTMLButtonElement).disabled).toBe(true);
      } else if (state.kind === "success") {
        expect(page.textContent).toContain("You're signed up");
        expect(page.textContent).toContain("Principal One's passkey is on iPhone 15");
        fireEvent.click(within(page).getByRole("button", { name: "Done" }));
        expect(onDone).toHaveBeenCalledTimes(1);
      } else if (state.kind === "error") {
        expect(page.textContent).toContain("The passkey wasn't saved");
        expect(within(page).getByTestId("owner-signup-create").textContent).toBe("Try again");
      } else {
        expect(page.textContent).toContain("No passkey made");
        expect(page.textContent).toContain("Nothing changed. This machine still knows you.");
      }
      unmount();
    }
  });

  it("Owner identity lists passkeys, removes one after a confirm (scope everywhere), offers Add passkey and Revoke everywhere", async () => {
    const now = Date.now();
    const ownerKey = (deviceId: string, label: string, kind: devicesApi.DeviceKind, lastSeenAt: number | null) => ({
      deviceId,
      label,
      deviceKind: kind,
      authKind: "webauthn_es256" as const,
      publicKeySpkiB64: "MFkw",
      publicKeyFingerprint: `fp_${deviceId}`,
      credentialId: `cred_${deviceId}`,
      keyEpoch: 2,
      role: "owner" as const,
      ownerName: "Principal One",
      status: "active" as const,
      scopes: ["read", "message", "operate"] as devicesApi.DeviceScope[],
      createdAt: now - 3600_000,
      approvedAt: now - 3600_000,
      lastSeenAt,
      revokedAt: null,
      revokedReason: null,
    });
    const harness = makeHarness({
      ownerEnrolled: true,
      devices: [
        ownerKey("dev_owner_iphone", "iPhone 15", "phone", now - 240_000),
        ownerKey("dev_owner_key", "Security key", "browser", null),
      ],
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} initialPage={{ kind: "owner" }} />);

    expect(await screen.findByRole("heading", { name: "Owner identity" })).toBeTruthy();
    const passkeys = await screen.findByTestId("devices-owner-passkeys");
    await waitFor(() => expect(passkeys.textContent).toContain("iPhone 15"));
    expect(passkeys.textContent).toContain("Security key");
    expect(passkeys.textContent).toContain("Last used 4 minutes ago");
    expect(passkeys.textContent).toContain("Not used yet");
    expect(within(passkeys).getByRole("button", { name: /Add passkey/ })).toBeTruthy();

    fireEvent.click(within(passkeys).getByTestId("owner-passkey-dev_owner_iphone"));
    expect(harness.invoke.mock.calls.some(([c]) => c === "owner_passkey_revoke")).toBe(false);
    const confirm = await screen.findByTestId("owner-remove-confirm");
    expect(confirm.textContent).toContain("Remove iPhone 15?");
    expect(confirm.textContent).toContain(
      "This passkey will no longer approve a connection. Your other passkeys will still work.",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("owner_passkey_revoke", {
        expectedGatewayUrl: GATEWAY,
        deviceId: "dev_owner_iphone",
        scope: "everywhere",
      });
    });

    fireEvent.click(screen.getByTestId("owner-revoke-everywhere"));
    fireEvent.click(await screen.findByTestId("owner-confirm-revoke-everywhere"));
    await waitFor(() => {
      expect(harness.invoke).toHaveBeenCalledWith("owner_passkey_revoke", {
        expectedGatewayUrl: GATEWAY,
        scope: "everywhere",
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

    fireEvent.click(await screen.findByTestId("devices-add-passkey"));
    const dlg = await screen.findByTestId("owner-signup-modal");
    fireEvent.click(within(dlg).getByRole("radio", { name: /This machine or a security key/ }));
    fireEvent.click(within(dlg).getByRole("button", { name: /Create passkey/i }));

    await waitFor(() => {
      expect(screen.getByTestId("owner-signup-modal").textContent).toContain("You're signed up");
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

  it("P1-3: Set up on your phone shows guidance instead of a 127.0.0.1 QR when no reachable HTTPS address exists, with machine and Remote access shortcuts", async () => {
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: { enabled: false, publicUrl: null, relayUrl: null },
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    fireEvent.click(await screen.findByTestId("devices-add-passkey"));
    fireEvent.click(within(await screen.findByTestId("owner-signup-modal")).getByRole("button", { name: /Create passkey/i }));

    const dlg = await screen.findByTestId("owner-signup-modal");
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Set up on your phone" })).toBeTruthy();
      expect(screen.getByTestId("owner-signup-unreachable").textContent).toContain(
        "Phones can't reach workstation yet. Turn on a relay or set your HTTPS address in Remote access, or create the passkey on this machine.",
      );
    });
    expect(screen.queryByTestId("owner-signup-qr-svg")).toBeNull();
    expect(dlg.textContent).not.toContain("127.0.0.1");
    expect(harness.invoke.mock.calls.some(([cmd]) => cmd === "device_issue_enrollment")).toBe(false);

    // Direct buttons to switch to on-machine passkey or open Reach settings.
    expect(within(screen.getByTestId("owner-signup-modal")).getByRole("button", { name: "Use this machine instead" })).toBeTruthy();
    const reachBtn = within(screen.getByTestId("owner-signup-modal")).getByRole("button", { name: "Change remote access" });
    fireEvent.click(reachBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
      expect(screen.getByTestId("devices-reach-panel")).toBeTruthy();
    });
  });

  it("P1-3: when a reachable HTTPS address exists, the phone QR uses device enrollment -> polls -> approves as owner -> continues to Pair a device", async () => {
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
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);

    fireEvent.click(within(await screen.findByTestId("owner-signup-modal")).getByRole("button", { name: /Create passkey/i }));

    const qrSvg = await screen.findByTestId("owner-signup-qr-svg");
    expect(screen.getByRole("heading", { name: "Set up on your phone" })).toBeTruthy();
    expect(screen.getByText("Scan the code, then follow the passkey prompt on your device.")).toBeTruthy();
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
        label: "Principal's iPhone",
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
          ownerName: "Principal One",
        });
      },
      { timeout: 4_000 },
    );

    await waitFor(() => {
      expect(screen.getByTestId("owner-signup-modal").textContent).toContain("You're signed up");
    });

    // Done leaves the passkey page and opens Pair a device.
    fireEvent.click(within(screen.getByTestId("owner-signup-modal")).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByTestId("owner-signup-modal")).toBeNull();
      expect(screen.getByTestId("pair-device-modal")).toBeTruthy();
    });
  });

  it("P1-3: QR signup handles refused/expired enrollment cleanly and stops polling on Cancel", async () => {
    const harness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: {
        enabled: true,
        carrierMode: "direct",
        publicUrl: "https://my-mac.example.com",
      },
    });
    render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} />);

    fireEvent.click(await screen.findByTestId("devices-add-passkey"));
    fireEvent.click(within(await screen.findByTestId("owner-signup-modal")).getByRole("button", { name: /Create passkey/i }));
    await screen.findByTestId("owner-signup-qr-svg");
    const dlg = screen.getByTestId("owner-signup-modal");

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

  it("keeps the step pages inside narrow widths: the Access CSS stacks the lead and wraps the footer below 660px", () => {
    const css = fs.readFileSync(path.join(__dirname, "access/access.css"), "utf8");
    expect(css).toMatch(/\.nx-ax-mid\s*\{[\s\S]*?max-width:\s*33\.125rem/);
    expect(css).toMatch(/@container nx-dash \(max-width: 41\.25rem\)\s*\{[\s\S]*?\.nx-ax-lead\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.nx-ax-foot\s*\{[\s\S]*?flex-wrap:\s*wrap/);
  });

  it("opens Create your passkey and Pair a device as pages in the Nexus view, not overlays", async () => {
    const signupHarness = makeHarness({
      ownerEnrolled: false,
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    const first = render(<DevicesRemoteAccessView ui={signupHarness.ui} onBack={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("devices-add-passkey"));
    const signupPage = await screen.findByTestId("owner-signup-modal");
    expect(signupPage.closest(".lens-dialog-frame-overlay")).toBeNull();
    expect(signupPage.closest('[data-testid="nexus-devices-view"]')?.getAttribute("data-page")).toBe("signup");
    first.unmount();

    const pairHarness = makeHarness({
      ownerEnrolled: true,
      remoteAccess: { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io" },
    });
    render(<DevicesRemoteAccessView ui={pairHarness.ui} onBack={vi.fn()} />);
    const pairBtn = await screen.findByTestId("devices-pair-btn");
    await waitFor(() => expect((pairBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pairBtn);
    const pairPage = await screen.findByTestId("pair-device-modal");
    expect(pairPage.closest(".lens-dialog-frame-overlay")).toBeNull();
    expect(pairPage.closest('[data-testid="nexus-devices-view"]')?.getAttribute("data-page")).toBe("pair");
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
    const view = render(<DevicesRemoteAccessView ui={harness.ui} onBack={vi.fn()} initialPage={{ kind: "reach" }} />);
    await screen.findByText(/Relay connecting/);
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
    expect(screen.queryByText(/Relay connecting/)).toBeNull();
    expect(screen.getByText(/Relay connected/)).toBeTruthy();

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
    render(<DevicesRemoteAccessView ui={stuckHarness.ui} onBack={vi.fn()} initialPage={{ kind: "reach" }} />);
    await screen.findByText(/Relay connecting/);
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

    // The Devices view has no Refresh button in the earlier implementation; drive the same hook refresh directly.
    const hook = renderHook(() =>
      devicesApi.useDevicesOverview(harness.ui.ctx.backend, GATEWAY, "scope-h2"),
    );
    await waitFor(() => expect(hook.result.current.overview?.remoteAccess.tunnelStatus?.state).toBe("connecting"));
    expect(hook.result.current.loading).toBe(false);

    // Advance close to the 2000ms readiness poll timer, then trigger manual Refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_800);
    });
    act(() => {
      void hook.result.current.refresh();
    });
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
    await waitFor(() => expect(hook.result.current.overview?.remoteAccess.tunnelStatus?.state).toBe("connected"));
    expect(hook.result.current.loading).toBe(false);
    expect(hook.result.current.error).toBeNull();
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
    const view = render(<DevicesRemoteAccessView ui={harnessA.ui} onBack={vi.fn()} initialPage={{ kind: "reach" }} />);
    await waitFor(() => {
      expect(harnessA.invoke.mock.calls.some(([c]) => c === "devices_overview")).toBe(true);
    });

    // 2. Switch the SAME mounted component to gateway B (no remount key on Dashboard/Settings).
    view.rerender(<DevicesRemoteAccessView ui={uiB} onBack={vi.fn()} initialPage={{ kind: "reach" }} />);
    await screen.findByText(/Relay connecting/);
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
    expect(screen.queryByText(/Relay connecting/)).toBeNull();
    expect(screen.getByText(/Relay connected/)).toBeTruthy();

    // 4. Release stale gateway A manual refresh; gateway B remains Connected and unaffected.
    const staleOverviewA = await baseInvokeA("devices_overview", {});
    await act(async () => {
      resolveA(staleOverviewA);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Relay connected/)).toBeTruthy();
    expect(GATEWAY_A).not.toBe(GATEWAY_B);
  });
});
