import { describe, it, expect } from "vitest";
import {
  parseOcularEnv,
  filterConsoleMessages,
  CONSOLE_ALLOWLIST,
  artifactDir,
  sha256Hex,
  deriveTruncated,
  deriveBitFlipped,
  CASES,
  BLOCKING_CASE_IDS,
  SELECTORS,
} from "./helpers.mjs";

describe("parseOcularEnv", () => {
  it("applies defaults when env is empty", () => {
    const cfg = parseOcularEnv({});
    expect(cfg.cdpUrl).toBe("http://127.0.0.1:9222");
    expect(cfg.gatewayUrl).toBe("http://localhost:4100");
    expect(cfg.webuiUrl).toBe("http://localhost:4100");
    expect(cfg.evidenceDir).toMatch(/tests\/ocular\/evidence$/);
  });
  it("respects overrides", () => {
    const cfg = parseOcularEnv({
      OCULAR_CDP_URL: "http://127.0.0.1:9223",
      OCULAR_GATEWAY_URL: "http://127.0.0.1:4141",
      OCULAR_EVIDENCE_DIR: "/tmp/ev",
    });
    expect(cfg.cdpUrl).toBe("http://127.0.0.1:9223");
    expect(cfg.gatewayUrl).toBe("http://127.0.0.1:4141");
    expect(cfg.evidenceDir).toBe("/tmp/ev");
  });
  it("rejects non-http CDP URLs", () => {
    expect(() => parseOcularEnv({ OCULAR_CDP_URL: "ws://x" })).toThrow(/http/i);
  });
});

describe("console allowlist", () => {
  it("filters known environment noise but keeps real errors", () => {
    const msgs = [
      { type: "error", text: "MESA-LOADER: failed to retrieve device information" },
      { type: "error", text: "amdgpu_get_auth (1) failed (-1)" },
      { type: "error", text: "Error invoking remote method 'lens:invoke': Error: sessions.load_session: session not found" },
      { type: "warn", text: "Maximum update depth exceeded" },
    ];
    const violations = filterConsoleMessages(msgs);
    expect(violations).toHaveLength(2);
    expect(violations[0].text).toMatch(/lens:invoke/);
    expect(violations[1].text).toMatch(/update depth/);
  });
  it("only inspects error and warn types", () => {
    expect(filterConsoleMessages([{ type: "log", text: "anything" }])).toHaveLength(0);
  });
  it("allowlist entries are RegExps", () => {
    for (const p of CONSOLE_ALLOWLIST) expect(p).toBeInstanceOf(RegExp);
  });
});

describe("artifactDir", () => {
  it("builds case-scoped timestamped dirs", () => {
    const d = artifactDir("/tmp/ev", "O2", new Date("2026-07-19T12:34:56Z"));
    expect(d).toBe("/tmp/ev/O2-20260719T123456Z");
  });
  it("rejects unknown case ids", () => {
    expect(() => artifactDir("/tmp/ev", "O99", new Date())).toThrow(/case/i);
  });
});

describe("fixture derivation", () => {
  const buf = Buffer.from([0x50, 0x41, 0x43, 0x54, 0xff, 0x00, 0x01, 0x02]);
  it("sha256Hex is stable", () => {
    expect(sha256Hex(Buffer.from("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("deriveTruncated keeps a strict prefix", () => {
    const t = deriveTruncated(buf, 4);
    expect(t.length).toBe(4);
    expect(t.equals(buf.subarray(0, 4))).toBe(true);
    expect(() => deriveTruncated(buf, 8)).toThrow(/strict/i);
  });
  it("deriveBitFlipped flips exactly one bit and does not mutate input", () => {
    const f = deriveBitFlipped(buf, 4, 0);
    expect(f[4]).toBe(0xfe);
    expect(buf[4]).toBe(0xff);
    let diffBits = 0;
    for (let i = 0; i < buf.length; i++) diffBits += ((f[i] ^ buf[i]).toString(2).match(/1/g) || []).length;
    expect(diffBits).toBe(1);
    expect(() => deriveBitFlipped(buf, 8, 0)).toThrow(/offset/i);
    expect(() => deriveBitFlipped(buf, 0, 8)).toThrow(/bit/i);
  });
});

describe("case catalog", () => {
  it("has 18 cases O1..O18 — no pseudocases; mechanism gates fold into O3/O4", () => {
    expect(CASES).toHaveLength(18);
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(18);
    for (let i = 1; i <= 18; i++) expect(ids).toContain(`O${i}`);
  });
  it("marks exactly the 11 blocking cases (9 prior + live-agent O17/O18)", () => {
    expect([...BLOCKING_CASE_IDS].sort()).toEqual(
      ["O1", "O11", "O12", "O13", "O17", "O18", "O2", "O3", "O4", "O5", "O7"],
    );
    for (const c of CASES) expect(c.blocking).toBe(BLOCKING_CASE_IDS.has(c.id));
  });
  it("every case has a title and run stage", () => {
    for (const c of CASES) {
      expect(c.title.length).toBeGreaterThan(3);
      expect(["boot", "composer", "queue", "recovery", "pactbin", "live-agent"]).toContain(c.stage);
    }
  });
  it("every case declares a human interaction path (no-internal-bypass rule)", () => {
    for (const c of CASES) {
      expect(typeof c.humanPath, `${c.id} humanPath`).toBe("string");
      expect(c.humanPath.length, `${c.id} humanPath`).toBeGreaterThan(10);
      // The human path must never route through app internals.
      expect(c.humanPath).not.toMatch(/lensElectron|invoke\(|store|bridge/i);
    }
  });
  it("mechanism gates require WS frame evidence", () => {
    // O12 included per Maintainer (m_a918aef3): daemon restart must prove the
    // subscriptions reconnect, not pass via REST-only hydration.
    for (const id of ["O3", "O4", "O11", "O12"]) {
      const c = CASES.find((x) => x.id === id);
      expect(c.wsEvidence, `${id} wsEvidence`).toBe(true);
    }
  });
});

describe("selectors", () => {
  it("exposes the composer + transcript selectors used across the suite", () => {
    expect(SELECTORS.composerInput).toBe("textarea.lens-composer-input");
    expect(SELECTORS.chatTurn).toBe(".lens-chat-turn");
    expect(SELECTORS.statusChip).toContain("chip");
  });
});

import {
  LAB_PROCESS_TARGETS, LAB_PROCESS_ACTIONS, LAB_FIXTURE_KINDS,
  labProcessArgs, labFixtureArgs, labDependencyFor, webuiDependencyFor, parseFixtureManifest, resolveFixtureSession, fixtureSessionIdFor, fixtureManifestPathFor, readFixtureManifestText, FIXTURE_MANIFEST_VERSION, WEBUI_CASES,
  labAgentsManifestPath, parseAgentsManifest,
  CREDENTIAL_ATTESTATION_VERSION, CREDENTIAL_ATTESTATION_PHASES,
  credentialAttestationPathFor, parseCredentialAttestation, releaseVerdict,
} from "./helpers.mjs";

describe("lab lifecycle contract", () => {
  it("builds lab-process argv for every action/target pair", () => {
    for (const action of LAB_PROCESS_ACTIONS) {
      for (const target of LAB_PROCESS_TARGETS) {
        expect(labProcessArgs(action, target)).toEqual(["lab-process", action, target]);
      }
    }
  });
  it("rejects unknown lab-process input", () => {
    expect(() => labProcessArgs("kill", "gateway")).toThrow(/action/);
    expect(() => labProcessArgs("restart", "renderer")).toThrow(/target/);
  });
  it("builds lab-fixture argv with --session id", () => {
    expect(labFixtureArgs("pactbin2-bitflip", "fx9")).toEqual(
      ["lab-fixture", "install", "pactbin2-bitflip", "--session", "fx9"]);
    expect(() => labFixtureArgs("pactbin1-old", "fx")).toThrow(/kind/);
    expect(() => labFixtureArgs("pactbin2-bitflip", "")).toThrow(/session/);
  });
  it("maps lab dependencies to Researcher's corrected cases (O11=gateway, O12=daemon)", () => {
    expect(labDependencyFor("O11").args).toEqual(["lab-process", "restart", "gateway"]);
    expect(labDependencyFor("O12").args).toEqual(["lab-process", "restart", "daemon"]);
    expect(labDependencyFor("O13").kind).toBe("pactbin2-truncated");
    expect(labDependencyFor("O14").kind).toBe("pactbin2-bitflip");
    expect(labDependencyFor("O17")).toEqual({ cmd: "lab-agent", kind: "codex" });
    expect(labDependencyFor("O18")).toEqual({ cmd: "lab-agent", kind: "claude" });
    // O9 is deterministic only with a lab-provisioned offline identity.
    expect(labDependencyFor("O9")).toEqual({ cmd: "lab-agent", kind: "offline" });
    // O16 (daemon down->offline affordance->up) needs discrete stop/start.
    expect(labDependencyFor("O16").args).toEqual(["lab-process", "stop", "daemon"]);
    expect(labDependencyFor("O1")).toBeNull();
  });
  it("maps WebUI reconnect pair to lab-process; the rest need only a live tab", () => {
    expect(webuiDependencyFor("W7").args).toEqual(["lab-process", "restart", "gateway"]);
    expect(webuiDependencyFor("W8").args).toEqual(["lab-process", "restart", "daemon"]);
    for (const id of ["W1", "W2", "W3", "W4", "W5", "W6"]) {
      expect(webuiDependencyFor(id), id).toBeNull();
    }
  });
});

describe("lab agents manifest binding (O9/O17/O18)", () => {
  const manifest = JSON.stringify([
    { name: "v015-codex", sessionId: "s_codex", agentId: "a_codex" },
    { name: "v015-claude", sessionId: "s_claude", agentId: "a_claude" },
    { name: "v015-offline", sessionId: "s_off", agentId: "a_off" },
  ]);
  it("resolves the exact seeded entry for a kind (whole-token match)", () => {
    expect(parseAgentsManifest(manifest, "codex").name).toBe("v015-codex");
    expect(parseAgentsManifest(manifest, "claude").sessionId).toBe("s_claude");
    expect(parseAgentsManifest(manifest, "offline").name).toBe("v015-offline");
  });
  it("accepts the {agents: [...]} wrapper shape", () => {
    const wrapped = JSON.stringify({ agents: [{ name: "v015-codex", sessionId: "s1" }] });
    expect(parseAgentsManifest(wrapped, "codex").sessionId).toBe("s1");
  });
  it("fails closed on zero or ambiguous matches", () => {
    expect(() => parseAgentsManifest(manifest, "gemini")).toThrow(/exactly one "gemini"/);
    const dup = JSON.stringify([
      { name: "v015-codex", sessionId: "s1" },
      { name: "codex-extra", sessionId: "s2" },
    ]);
    expect(() => parseAgentsManifest(dup, "codex")).toThrow(/got 2/);
  });
  it("fails closed on malformed JSON, empty rosters, and missing sessionId", () => {
    expect(() => parseAgentsManifest("not json", "codex")).toThrow(/not valid JSON/);
    expect(() => parseAgentsManifest("[]", "codex")).toThrow(/no agents/);
    expect(() => parseAgentsManifest(JSON.stringify([{ name: "v015-codex" }]), "codex"))
      .toThrow(/missing its sessionId/);
  });
  it("kind matching never falls back to substrings inside tokens", () => {
    // "codexer" must NOT bind kind "codex": token equality, not substring.
    const near = JSON.stringify([{ name: "v015-codexer", sessionId: "s1" }]);
    expect(() => parseAgentsManifest(near, "codex")).toThrow(/got 0/);
  });
  it("locates lab/agents.json only inside the lab, under NEXUS_LAB_ROOT", () => {
    expect(labAgentsManifestPath({ OCULAR_LAB: "1", NEXUS_LAB_ROOT: "/tmp/nexus-lens-home" }))
      .toBe("/tmp/nexus-lens-home/lab/agents.json");
    expect(() => labAgentsManifestPath({ NEXUS_LAB_ROOT: "/tmp/x" })).toThrow(/OCULAR_LAB=1/);
    expect(() => labAgentsManifestPath({ OCULAR_LAB: "1" })).toThrow(/NEXUS_LAB_ROOT/);
  });
});

describe("corrected case mapping (O13-O16)", () => {
  const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
  it("O13=truncated (blocking), O14=bitflip, O15=credential, O16=daemon down/up", () => {
    expect(byId.O13.title).toMatch(/Truncated/);
    expect(byId.O13.blocking).toBe(true);
    expect(byId.O13.fixture).toBe("pactbin2-truncated");
    expect(byId.O14.title).toMatch(/Bit-flipped/);
    expect(byId.O14.fixture).toBe("pactbin2-bitflip");
    expect(byId.O15.title).toMatch(/credential/i);
    // Maintainer (m_a918aef3): O16 stays daemon down/up recovery; session-load
    // failure surfaces are folded into O13/O14.
    expect(byId.O16.title).toMatch(/Daemon down.*offline affordance.*without Lens reload/i);
    expect(byId.O16.title).not.toMatch(/Session load failure/i);
    expect(byId.O13.title).toMatch(/no silent blank transcript/i);
    expect(byId.O14.title).toMatch(/never a silent blank transcript/i);
    expect(byId.O11.title).toMatch(/Gateway restart/i);
    expect(byId.O12.title).toMatch(/Daemon restart \+ PACTBIN2 rehydration/i);
    expect(byId.O12.wsEvidence).toBe(true);
    for (const id of ["O13", "O14", "O15", "O16"]) {
      expect(byId[id].title).not.toMatch(/PACTBIN1 full-open/);
    }
  });
  it("LENS_CDP_URL wins over legacy OCULAR_CDP_URL", () => {
    const cfg = parseOcularEnv({
      LENS_CDP_URL: "http://127.0.0.1:9222",
      OCULAR_CDP_URL: "http://127.0.0.1:4553",
    });
    expect(cfg.cdpUrl).toBe("http://127.0.0.1:9222");
  });
});

describe("deterministic fixture manifest (no globbing)", () => {
  const good = JSON.stringify({
    version: 1,
    runId: "burn-20260719",
    candidate: { readinessSha256: "cc".repeat(32) },
    sessions: {
      "pactbin2-truncated": { sessionId: "s_fx1", title: "Truncated fixture", pactPath: "/tmp/nexus-lens-home/lens-data/fx1.pact" },
      "pactbin2-bitflip": { sessionId: "s_fx2", title: "Bitflip fixture", pactPath: "/tmp/nexus-lens-home/lens-data/fx2.pact" },
    },
  });
  it("derives the manifest location from the validated lab root (no hardcode)", () => {
    expect(fixtureManifestPathFor("/tmp/nexus-lens-home")).toBe("/tmp/nexus-lens-home/lab/fixtures.json");
    expect(FIXTURE_MANIFEST_VERSION).toBe(1);
  });
  it("refuses noncanonical lab roots", () => {
    expect(() => fixtureManifestPathFor("relative/root")).toThrow(/absolute/);
    expect(() => fixtureManifestPathFor("/tmp/../etc")).toThrow(/canonical/);
    expect(() => fixtureManifestPathFor("")).toThrow(/absolute/);
  });
  it("parses a valid manifest and resolves both fixture kinds", () => {
    const m = parseFixtureManifest(good);
    expect(resolveFixtureSession(m, "pactbin2-truncated").sessionId).toBe("s_fx1");
    expect(resolveFixtureSession(m, "pactbin2-bitflip").pactPath).toMatch(/fx2\.pact$/);
  });
  it("rejects bad JSON, wrong version, and incomplete entries", () => {
    expect(() => parseFixtureManifest("{nope")).toThrow(/valid JSON/);
    expect(() => parseFixtureManifest('{"version":2,"sessions":{}}')).toThrow(/version/);
    const m = parseFixtureManifest(`{"version":1,"runId":"burn-20260719","candidate":{"readinessSha256":"${"cc".repeat(32)}"},"sessions":{"pactbin2-truncated":{"sessionId":"s","title":"t"}}}`);
    expect(() => resolveFixtureSession(m, "pactbin2-truncated")).toThrow(/pactPath/);
    expect(() => resolveFixtureSession(m, "pactbin2-bitflip")).toThrow(/no session/);
    expect(() => resolveFixtureSession(m, "pactbin1-old")).toThrow(/unknown fixture kind/);
  });
  // Run/candidate binding (Maintainer, thread:lens-live-blockers): a same-version
  // manifest left over from a previous burn must fail BEFORE O13/O14 resolve.
  it("requires runId and candidate identity in the manifest", () => {
    const unbound = JSON.parse(good);
    delete unbound.runId;
    delete unbound.candidate;
    expect(() => parseFixtureManifest(JSON.stringify(unbound))).toThrow(/runId/);
    unbound.runId = "burn-20260719";
    expect(() => parseFixtureManifest(JSON.stringify(unbound))).toThrow(/readinessSha256/);
    // A legacy manifest carrying only candidate.sha256 predates the readiness
    // ledger contract and must be rejected, not silently accepted.
    unbound.candidate = { sha256: "cc".repeat(32) };
    expect(() => parseFixtureManifest(JSON.stringify(unbound))).toThrow(/readinessSha256/);
  });
  it("rejects a manifest bound to a different run or readiness ledger", () => {
    const bound = JSON.parse(good);
    bound.runId = "burn-20260719";
    bound.candidate = { readinessSha256: "aa".repeat(32) };
    const text = JSON.stringify(bound);
    const expected = { runId: "burn-20260719", readinessSha256: "aa".repeat(32) };
    expect(parseFixtureManifest(text, expected).runId).toBe("burn-20260719");
    expect(() => parseFixtureManifest(text, { ...expected, runId: "burn-20260601" })).toThrow(/runId .*does not match/);
    expect(() => parseFixtureManifest(text, { ...expected, readinessSha256: "bb".repeat(32) })).toThrow(/readinessSha256 .*does not match/);
  });
});

// O13/O14 must EXECUTE the approved lab-fixture hook before resolving the
// manifest (Maintainer, m_5117745c): a fresh packed lab has no fixtures.json until
// the runner installs. The install id is deterministic, run-bound, and safe.
describe("run-bound fixture install ids", () => {
  it("derives a deterministic, run-bound, safe session id", () => {
    const a = fixtureSessionIdFor("pactbin2-truncated", "burn-20260719");
    const b = fixtureSessionIdFor("pactbin2-truncated", "burn-20260719");
    expect(a).toBe(b);
    expect(a).toContain("pactbin2-truncated");
    expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(fixtureSessionIdFor("pactbin2-bitflip", "burn-20260719")).not.toBe(a);
    expect(fixtureSessionIdFor("pactbin2-truncated", "burn-20260720")).not.toBe(a);
  });
  // Producer boundary (Reviewer): lab-fixture's SAFE_ID caps ids at 128 chars. The
  // id must be a bounded digest so even a max-length valid runId cannot
  // overflow the producer contract — and reruns stay idempotent.
  it("stays within the producer 128-char SAFE_ID bound for any runId", () => {
    const hugeRun = "burn-" + "x".repeat(4096);
    const a = fixtureSessionIdFor("pactbin2-truncated", hugeRun);
    const b = fixtureSessionIdFor("pactbin2-truncated", hugeRun);
    expect(a).toBe(b); // idempotent rerun
    expect(a.length).toBeLessThanOrEqual(128);
    expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(fixtureSessionIdFor("pactbin2-bitflip", hugeRun).length).toBeLessThanOrEqual(128);
  });
  it("digests unsafe runId bytes instead of refusing (id safe by construction)", () => {
    const id = fixtureSessionIdFor("pactbin2-truncated", "burn 2026/07!");
    expect(id).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(id.length).toBeLessThanOrEqual(128);
  });
  it("rejects unknown kinds and missing runIds", () => {
    expect(() => fixtureSessionIdFor("pactbin1-old", "burn-20260719")).toThrow(/kind/);
    expect(() => fixtureSessionIdFor("pactbin2-truncated", "")).toThrow(/runId/);
    expect(() => fixtureSessionIdFor("pactbin2-truncated", undefined)).toThrow(/runId/);
  });
  it("produces argv accepted by labFixtureArgs", () => {
    const id = fixtureSessionIdFor("pactbin2-bitflip", "burn-20260719");
    expect(labFixtureArgs("pactbin2-bitflip", id)).toEqual(
      ["lab-fixture", "install", "pactbin2-bitflip", "--session", id]);
  });
});

describe("WebUI companion gate", () => {
  it("covers roster, thread, DM, stream, send, reload, gateway+daemon reconnect", () => {
    expect(WEBUI_CASES).toHaveLength(8);
    const titles = WEBUI_CASES.map((c) => c.title).join(" | ");
    for (const re of [/Roster/i, /Thread/i, /DM/i, /stream/i, /send/i, /Reload/i, /Gateway reconnect/i, /Daemon reconnect/i]) {
      expect(titles).toMatch(re);
    }
    for (const c of WEBUI_CASES) {
      expect(c.surface).toBe("webui");
      expect(c.humanPath.length).toBeGreaterThan(10);
      expect(c.humanPath).not.toMatch(/lensElectron|invoke\(|store|bridge/i);
    }
  });
});

// ---- Maintainer's cross-repo audit blockers (m_e79a06e8) ----

describe("artifactDir accepts WebUI companion ids (audit blocker 5)", () => {
  it("W ids resolve to timestamped dirs like O ids", () => {
    const d = artifactDir("/tmp/ev", "W3", new Date("2026-07-19T12:34:56Z"));
    expect(d).toBe("/tmp/ev/W3-20260719T123456Z");
  });
  it("unknown W ids still refuse", () => {
    expect(() => artifactDir("/tmp/ev", "W99", new Date())).toThrow(/case/i);
  });
});

describe("O15 credential attestation (audit blocker 6)", () => {
  const validDoc = () => ({
    version: CREDENTIAL_ATTESTATION_VERSION,
    phase: "wedged",
    runId: "burn-20260719",
    readinessSha256: "a".repeat(64),
    candidateSha256: "b".repeat(64),
    cycle: "c1",
    marker: "ocular-probe-000001",
    receipts: {
      pre: { sha256: "c".repeat(64), at: "2026-07-19T00:00:00Z" },
      wedge: { sha256: "d".repeat(64), at: "2026-07-19T00:00:01Z" },
    },
  });
  const restoredDoc = () => ({
    ...validDoc(),
    phase: "restored",
    restoredExact: true,
    receipts: {
      ...validDoc().receipts,
      restored: { sha256: "c".repeat(64), at: "2026-07-19T00:00:02Z" },
    },
  });
  it("exposes the frozen phase list and version", () => {
    expect(CREDENTIAL_ATTESTATION_VERSION).toBe(1);
    expect(CREDENTIAL_ATTESTATION_PHASES).toEqual(["wedged", "restored"]);
  });
  it("attestation paths are phase-scoped and reject unknown phases", () => {
    expect(credentialAttestationPathFor("/lab", "wedged")).toMatch(/credential-attestation\.wedged\.json$/);
    expect(credentialAttestationPathFor("/lab", "restored")).toMatch(/credential-attestation\.restored\.json$/);
    expect(() => credentialAttestationPathFor("/lab", "corrupt")).toThrow(/phase/);
  });
  it("parses a valid attestation and enforces phase + run binding", () => {
    const text = JSON.stringify(validDoc());
    expect(parseCredentialAttestation(text, { phase: "wedged", runId: "burn-20260719" }).runId).toBe("burn-20260719");
    expect(() => parseCredentialAttestation(text, { phase: "restored" })).toThrow(/restored-phase/);
    expect(() => parseCredentialAttestation(text, { runId: "other-run" })).toThrow(/not this run/);
  });
  it("rejects bad JSON, wrong version, unknown phase, missing fields, short hashes", () => {
    expect(() => parseCredentialAttestation("{not json")).toThrow(/valid JSON/);
    expect(() => parseCredentialAttestation(JSON.stringify({ ...validDoc(), version: 2 }))).toThrow(/version/);
    expect(() => parseCredentialAttestation(JSON.stringify({ ...validDoc(), phase: "corrupt" }))).toThrow(/phase/);
    expect(() => parseCredentialAttestation(JSON.stringify({ ...validDoc(), runId: "" }))).toThrow(/missing runId/);
    expect(() => parseCredentialAttestation(JSON.stringify({ ...validDoc(), readinessSha256: "ab" }))).toThrow(/64-hex/);
  });
  it("binds to the lab's READINESS and CANDIDATE ledgers when expected", () => {
    const text = JSON.stringify(validDoc());
    expect(() => parseCredentialAttestation(text, { readinessSha256: "f".repeat(64) })).toThrow(/READINESS binding/);
    expect(() => parseCredentialAttestation(text, { candidateSha256: "f".repeat(64) })).toThrow(/CANDIDATE binding/);
    expect(parseCredentialAttestation(text, {
      readinessSha256: "a".repeat(64), candidateSha256: "b".repeat(64),
    }).candidateSha256).toBe("b".repeat(64));
  });
  it("enforces the receipt bracket: wedge must change state, wedged must not claim restoration", () => {
    const noWedge = validDoc();
    noWedge.receipts.wedge = { ...noWedge.receipts.pre };
    expect(() => parseCredentialAttestation(JSON.stringify(noWedge))).toThrow(/changed nothing/);
    const early = validDoc();
    early.receipts.restored = { sha256: "c".repeat(64), at: "2026-07-19T00:00:02Z" };
    expect(() => parseCredentialAttestation(JSON.stringify(early))).toThrow(/must not claim restoration/);
  });
  it("restored phase requires restoredExact:true and exact pre-hash restoration", () => {
    expect(parseCredentialAttestation(JSON.stringify(restoredDoc()), { phase: "restored" }).restoredExact).toBe(true);
    const notExact = restoredDoc();
    delete notExact.restoredExact;
    expect(() => parseCredentialAttestation(JSON.stringify(notExact))).toThrow(/restoredExact/);
    const drifted = restoredDoc();
    drifted.receipts.restored.sha256 = "e".repeat(64);
    expect(() => parseCredentialAttestation(JSON.stringify(drifted))).toThrow(/exact restoration/);
  });
  it("refuses attestations that leak raw client-key material", () => {
    const doc = { ...validDoc(), marker: "nexus_ck_0123456789abcdef" };
    expect(() => parseCredentialAttestation(JSON.stringify(doc))).toThrow(/redact/);
  });
  it("O15 declares the typed dependency (refused outside the lab)", () => {
    expect(labDependencyFor("O15")).toEqual({ cmd: "credential-attestation" });
  });
});

describe("release verdict is strict across O1-O18 (audit blocker 4)", () => {
  const r = (id, status, blocking = false) => ({ id, status, blocking });
  it("release mode fails on ANY FAIL/REFUSED/SKIP, not only blocking", () => {
    expect(releaseVerdict([r("O1", "PASS"), r("O15", "SKIP")], { release: true }).exitCode).toBe(1);
    expect(releaseVerdict([r("O1", "PASS"), r("O13", "REFUSED")], { release: true }).exitCode).toBe(1);
    expect(releaseVerdict([r("O1", "FAIL")], { release: true }).exitCode).toBe(1);
    expect(releaseVerdict([r("O1", "PASS"), r("O2", "PASS")], { release: true }).exitCode).toBe(0);
  });
  it("release mode reports every non-PASS offender", () => {
    const v = releaseVerdict([r("O1", "PASS"), r("O5", "SKIP"), r("O13", "REFUSED")], { release: true });
    expect(v.offenders.map((o) => o.id)).toEqual(["O5", "O13"]);
  });
  it("non-release keeps the historical blocking-only gate", () => {
    expect(releaseVerdict([r("O9", "FAIL", false)], { release: false }).exitCode).toBe(0);
    expect(releaseVerdict([r("O2", "FAIL", true)], { release: false }).exitCode).toBe(1);
    expect(releaseVerdict([r("O5", "SKIP", true)], { release: false }).exitCode).toBe(0);
  });
});

// ---- Reviewer blocker 4: fixtures.json read must be root-contained + no-follow ----
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";

describe("readFixtureManifestText containment", () => {
  const mkRoot = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-labroot-"));

  it("reads a real fixtures.json under the validated root", () => {
    const root = mkRoot();
    fs.mkdirSync(nodePath.join(root, "lab"));
    fs.writeFileSync(nodePath.join(root, "lab", "fixtures.json"), '{"version":1}');
    expect(readFixtureManifestText(root)).toBe('{"version":1}');
  });

  it("refuses a symlinked fixtures.json (no-follow)", () => {
    const root = mkRoot();
    fs.mkdirSync(nodePath.join(root, "lab"));
    const outside = nodePath.join(root, "outside.json");
    fs.writeFileSync(outside, '{"version":1}');
    fs.symlinkSync(outside, nodePath.join(root, "lab", "fixtures.json"));
    expect(() => readFixtureManifestText(root)).toThrow(/symlink|ELOOP/i);
  });

  it("refuses a symlinked lab/ directory", () => {
    const root = mkRoot();
    const realLab = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-otherlab-"));
    fs.writeFileSync(nodePath.join(realLab, "fixtures.json"), '{"version":1}');
    fs.symlinkSync(realLab, nodePath.join(root, "lab"));
    expect(() => readFixtureManifestText(root)).toThrow(/symlink/i);
  });
});

// ---- run-bound primary PACTBIN2 source (Maintainer m_2dce9627) ----
import {
  PACTBIN2_MAGIC, hasPactbin2Magic, sessionsRootFor,
  snapshotSessionPacts, bindPrimaryPact, collectLabLogs,
} from "./helpers.mjs";

describe("primary PACTBIN2 source binding", () => {
  const mkSessions = () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-pacts-"));
    const addSession = (id, bytes = Buffer.concat([PACTBIN2_MAGIC, Buffer.from("rest")])) => {
      const dir = nodePath.join(root, id, "pact");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(nodePath.join(dir, "session.pact"), bytes);
    };
    return { root, addSession };
  };

  it("magic check requires the literal PACTBIN2 prefix", () => {
    expect(hasPactbin2Magic(Buffer.concat([PACTBIN2_MAGIC, Buffer.from("x")]))).toBe(true);
    expect(hasPactbin2Magic(Buffer.from("PACTBIN1xxxx"))).toBe(false);
    expect(hasPactbin2Magic(Buffer.from("PACT"))).toBe(false);
    expect(hasPactbin2Magic("PACTBIN2 not a buffer")).toBe(false);
  });

  it("sessionsRootFor derives the fixed lab layout and rejects relative roots", () => {
    expect(sessionsRootFor("/tmp/nexus-lens-home")).toBe("/tmp/nexus-lens-home/lens-data/sessions");
    expect(() => sessionsRootFor("relative/root")).toThrow(/absolute/);
  });

  it("snapshot is sorted, safe-id constrained, and refuses symlink/non-regular ancestry", () => {
    const { root, addSession } = mkSessions();
    addSession("s_zulu");
    addSession("s_alpha");
    expect([...snapshotSessionPacts(root).keys()]).toEqual(["s_alpha", "s_zulu"]); // sorted
    fs.mkdirSync(nodePath.join(root, "bad id!"), { recursive: true });
    expect(() => snapshotSessionPacts(root)).toThrow(/unsafe session id/);
    fs.rmSync(nodePath.join(root, "bad id!"), { recursive: true, force: true });
    // symlinked session dir must throw, not silently bind elsewhere
    const foreign = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-foreign-"));
    fs.mkdirSync(nodePath.join(foreign, "pact"), { recursive: true });
    fs.writeFileSync(nodePath.join(foreign, "pact", "session.pact"), PACTBIN2_MAGIC);
    fs.symlinkSync(foreign, nodePath.join(root, "s_linked"));
    expect(() => snapshotSessionPacts(root)).toThrow(/symlinked session dir/);
    fs.unlinkSync(nodePath.join(root, "s_linked"));
    // symlinked session.pact must throw too
    addSession("s_ok");
    const linkTarget = nodePath.join(foreign, "pact", "session.pact");
    fs.mkdirSync(nodePath.join(root, "s_link2", "pact"), { recursive: true });
    fs.symlinkSync(linkTarget, nodePath.join(root, "s_link2", "pact", "session.pact"));
    expect(() => snapshotSessionPacts(root)).toThrow(/non-regular session\.pact/);
  });

  it("snapshot finds only exact sessions/<id>/pact/session.pact files", () => {
    const { root, addSession } = mkSessions();
    addSession("s_one");
    addSession("s_two");
    fs.mkdirSync(nodePath.join(root, "s_empty"), { recursive: true }); // no pact
    fs.writeFileSync(nodePath.join(root, "strayfile"), "x"); // not a dir
    const snap = snapshotSessionPacts(root);
    expect([...snap.keys()].sort()).toEqual(["s_one", "s_two"]);
    expect(snap.get("s_one")).toBe(nodePath.join(root, "s_one", "pact", "session.pact"));
    expect(snapshotSessionPacts("/nonexistent/root").size).toBe(0);
  });

  it("binds exactly one NEW session; zero or many fail closed", () => {
    const { root, addSession } = mkSessions();
    addSession("s_pre");
    const before = snapshotSessionPacts(root);
    expect(() => bindPrimaryPact(before, snapshotSessionPacts(root))).toThrow(/got 0/);
    addSession("s_new");
    const one = bindPrimaryPact(before, snapshotSessionPacts(root));
    expect(one.sessionId).toBe("s_new");
    expect(one.pactPath).toMatch(/s_new\/pact\/session\.pact$/);
    addSession("s_another");
    expect(() => bindPrimaryPact(before, snapshotSessionPacts(root))).toThrow(/got 2/);
  });

  it("collectLabLogs: exactly {daemon,gateway,lens}, redacted tails, honest absence", () => {
    const labRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-lablogs-"));
    fs.mkdirSync(nodePath.join(labRoot, "nexus"), { recursive: true });
    fs.writeFileSync(nodePath.join(labRoot, "nexus", "daemon.log"),
      "hello nexus_ck_deadbeef01 and Cookie: nexus_human=h_secret; done");
    const logs = collectLabLogs(labRoot);
    expect(Object.keys(logs).sort()).toEqual(["daemon", "gateway", "lens"]);
    expect(logs.daemon.tail).not.toMatch(/nexus_ck_deadbeef01|h_secret/);
    expect(logs.daemon.tail).toMatch(/REDACTED/);
    expect(logs.lens.absent).toBe(true);
    expect(logs.lens.path).toBe(nodePath.join(labRoot, "lab", "lens.log"));
    expect(collectLabLogs("")).toBeNull();
  });
});

// ---- shared no-follow containment (Maintainer m_6a1ad52f) ----
import { assertContainedSessionPact } from "./helpers.mjs";

describe("assertContainedSessionPact", () => {
  const mk = () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-contain-"));
    const dir = nodePath.join(root, "s_fix", "pact");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, "session.pact"), PACTBIN2_MAGIC);
    return root;
  };
  it("accepts only the exact contained path for a safe id", () => {
    const root = mk();
    const expected = nodePath.join(root, "s_fix", "pact", "session.pact");
    expect(assertContainedSessionPact(root, "s_fix", expected)).toBe(expected);
    expect(assertContainedSessionPact(root, "s_fix")).toBe(expected); // path optional
    expect(() => assertContainedSessionPact(root, "s_fix", "/etc/passwd"))
      .toThrow(/not the contained/);
    expect(() => assertContainedSessionPact(root, "../escape", undefined))
      .toThrow(/unsafe session id/);
  });
  it("refuses symlink ancestry and multi-link files", () => {
    const root = mk();
    const foreign = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ocular-contain-f-"));
    fs.mkdirSync(nodePath.join(foreign, "pact"), { recursive: true });
    fs.writeFileSync(nodePath.join(foreign, "pact", "session.pact"), PACTBIN2_MAGIC);
    fs.symlinkSync(foreign, nodePath.join(root, "s_link"));
    expect(() => assertContainedSessionPact(root, "s_link"))
      .toThrow(/non-directory ancestry/);
    // hardlinked pact (nlink=2) refused
    fs.mkdirSync(nodePath.join(root, "s_hard", "pact"), { recursive: true });
    fs.linkSync(nodePath.join(root, "s_fix", "pact", "session.pact"),
      nodePath.join(root, "s_hard", "pact", "session.pact"));
    expect(() => assertContainedSessionPact(root, "s_hard"))
      .toThrow(/multi-link/);
  });
});
