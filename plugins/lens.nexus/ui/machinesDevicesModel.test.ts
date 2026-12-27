import { describe, expect, it } from "vitest";
import {
  buildMachinesDevicesViewModel,
  classifyReachWay,
} from "./machinesDevicesModel";
import { OPT_IN_EGREGORE_RELAY_URL } from "./ownerAuthPolicy";
import type { DevicesStoreSnapshot } from "./devicesStore";
import type { PeerLinksStoreSnapshot } from "./peerLinksStore";
import type { NexusMember } from "./model";

describe("machinesDevicesModel", () => {
  it("classifies all five reach ways accurately including Egregore relay", () => {
    expect(classifyReachWay(null)).toBe("none");
    expect(
      classifyReachWay({
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: OPT_IN_EGREGORE_RELAY_URL,
        policyRevision: 1,
        updatedAt: 1,
      }),
    ).toBe("egregore_relay");
    expect(
      classifyReachWay({
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: "https://relay.custom.example",
        policyRevision: 1,
        updatedAt: 1,
      }),
    ).toBe("self_hosted_relay");
    expect(
      classifyReachWay({
        enabled: true,
        carrierMode: "proxy",
        publicUrl: "https://box.example.ts.net",
        relayUrl: null,
        policyRevision: 1,
        updatedAt: 1,
      }),
    ).toBe("proxy");
    expect(
      classifyReachWay({
        enabled: true,
        carrierMode: "direct",
        publicUrl: "https://nexus.mydomain.example",
        relayUrl: null,
        policyRevision: 1,
        updatedAt: 1,
      }),
    ).toBe("direct");
  });

  it("projects pending device requests, paired devices, passkeys, linked machines, queued DMs, and version mismatch", () => {
    const now = Date.UTC(2026, 11, 26, 10, 0, 0);
    const devicesState: DevicesStoreSnapshot = {
      status: "ready",
      observedAt: now,
      error: null,
      revision: 1,
      ownerAuth: {
        ownerEnrolled: true,
        ownerName: "Operator",
        webAuthnRpId: "example.com",
        remoteAccessEnabled: true,
        directLoopback: true,
        principalType: "owner",
        nodeId: "n_local",
        keyEpoch: 1,
        localOperatorName: "Operator",
      },
      overview: {
        nodeId: "n_local",
        keyEpoch: 1,
        signingFingerprint: "fp_1234",
        publicKeySpkiB64: "pk",
        remoteAccess: {
          enabled: true,
          carrierMode: "relay",
          publicUrl: null,
          relayUrl: OPT_IN_EGREGORE_RELAY_URL,
          effectivePublicUrl: "https://relay.example/you",
          policyRevision: 2,
          updatedAt: now,
          pairing: { sharedPasskeyDomain: "relay.example", relayBlind: true, ready: true },
        },
        devices: [
          {
            deviceId: "dev-phone",
            label: "Phone",
            deviceKind: "phone",
            authKind: "webauthn_es256",
            publicKeySpkiB64: "a",
            publicKeyFingerprint: "fp-a",
            credentialId: "c1",
            keyEpoch: 1,
            role: "device",
            status: "active",
            scopes: ["read", "message"],
            createdAt: now - 86_400_000,
            approvedAt: now - 86_400_000,
            lastSeenAt: now - 30_000,
            revokedAt: null,
            revokedReason: null,
          },
          {
            deviceId: "dev-pk",
            label: "This computer",
            deviceKind: "desktop",
            authKind: "webauthn_es256",
            publicKeySpkiB64: "b",
            publicKeyFingerprint: "fp-b",
            credentialId: "c2",
            keyEpoch: 1,
            role: "owner",
            status: "active",
            scopes: ["read", "message", "operate"],
            createdAt: now - 86_400_000,
            approvedAt: now - 86_400_000,
            lastSeenAt: now - 60_000,
            revokedAt: null,
            revokedReason: null,
          },
          {
            deviceId: "dev-old",
            label: "Old phone",
            deviceKind: "phone",
            authKind: "webauthn_es256",
            publicKeySpkiB64: "c",
            publicKeyFingerprint: "fp-c",
            credentialId: null,
            keyEpoch: 1,
            role: "device",
            status: "revoked",
            scopes: [],
            createdAt: now - 10 * 86_400_000,
            approvedAt: now - 10 * 86_400_000,
            lastSeenAt: null,
            revokedAt: now - 2 * 86_400_000,
            revokedReason: null,
          },
        ],
        enrollments: [
          {
            enrollmentId: "enr-1",
            confirmationCode: "4821 07",
            label: "New phone",
            deviceKind: "phone",
            authKind: "webauthn_es256",
            publicKeyFingerprint: "fp-new",
            credentialId: null,
            status: "claimed",
            expiresAt: now + 300_000,
            createdAt: now - 60_000,
            claimedAt: now - 30_000,
            resolvedAt: null,
            approvedDeviceId: null,
          },
        ],
      },
    };

    const peerLinksState: PeerLinksStoreSnapshot = {
      status: "ready",
      localNode: "workstation",
      ownerName: "Operator",
      fingerprint: "fp_1234",
      localNexusVersion: "0.3.3",
      links: [
        {
          node: "builder",
          direction: "outbound",
          mode: "owner",
          status: "connected",
          generation: 1,
          rosterSynced: true,
          rosterRevision: 1,
          remoteNexusVersion: "0.3.2",
          remoteAgentCount: 1,
          queuedDmCount: 0,
          lastConnectedAt: now - 10_000,
          createdAt: now - 86_400_000,
          updatedAt: now,
        },
        {
          node: "other-computer",
          direction: "outbound",
          mode: "owner",
          status: "disconnected",
          generation: 1,
          rosterSynced: false,
          rosterRevision: 1,
          remoteNexusVersion: "0.3.3",
          remoteAgentCount: 1,
          queuedDmCount: 3,
          lastDisconnectedAt: now - 2 * 3_600_000,
          createdAt: now - 86_400_000,
          updatedAt: now,
        },
      ],
      invites: [
        {
          inviteId: "inv-1",
          node: "laptop",
          mode: "owner",
          expiresAt: now + 10 * 3_600_000,
          grants: [],
          createdAt: now - 60_000,
          status: "active",
        },
      ],
      detailsByNode: {},
      error: null,
      observedAt: now,
      revision: 1,
    };

    const members: NexusMember[] = [
      {
        name: "LocalAgent",
        kind: "agent",
        agent: "claude",
        agentId: "ag-local",
        sessionId: "s-local",
        role: null,
        currentWork: null,
        presence: "busy",
      },
      {
        name: "RemoteBuilder",
        kind: "agent",
        agent: "codex",
        agentId: "ag-remote",
        sessionId: "s-remote",
        role: null,
        currentWork: null,
        presence: "idle",
        node: "builder",
        remote: true,
      },
    ];

    const model = buildMachinesDevicesViewModel({
      connected: true,
      members,
      runtimes: [],
      threads: [{ name: "builds" } as never],
      devicesState,
      peerLinksState,
      search: "",
      now,
    });

    expect(model.wayIn.usesEgregoreRelay).toBe(true);
    expect(model.wayIn.pairingReady).toBe(true);
    expect(model.connectedCount).toBe(2); // 1 online phone + 1 connected machine
    expect(model.hero.kind).toBe("request");
    expect(model.devices).toHaveLength(1);
    expect(model.devices[0]?.online).toBe(true);
    expect(model.removedDevices).toHaveLength(1);
    expect(model.passkeys).toHaveLength(1);
    expect(model.thisComputer.localAgentCount).toBe(1);
    expect(model.machines.find((m) => m.node === "builder")?.versionDiffers).toBe(true);
    const offlineMachine = model.machines.find((m) => m.node === "other-computer");
    expect(offlineMachine?.queuedDmCount).toBe(3);
    expect(offlineMachine?.summaryLine).toMatch(/^Can't be reached since .+, 3 messages wait$/);
    expect(model.invites).toHaveLength(1);

    const noStampModel = buildMachinesDevicesViewModel({
      connected: true,
      members,
      runtimes: [],
      threads: [],
      devicesState,
      peerLinksState: {
        ...peerLinksState,
        links: [
          {
            node: "silent-box",
            direction: "outbound",
            mode: "owner",
            status: "disconnected",
            generation: 1,
            rosterSynced: false,
            rosterRevision: 1,
            remoteAgentCount: 0,
            queuedDmCount: 0,
            createdAt: now - 86_400_000,
            updatedAt: now,
          },
        ],
      },
      search: "",
      now,
    });
    expect(noStampModel.machines[0]?.summaryLine).toBe("Can't be reached");
  });
});
