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
  it("has 20 cases: O1..O18 plus the accepted O3a/O4a mechanism gates", () => {
    expect(CASES).toHaveLength(20);
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(20);
    for (let i = 1; i <= 18; i++) expect(ids).toContain(`O${i}`);
    expect(ids).toContain("O3a");
    expect(ids).toContain("O4a");
  });
  it("marks exactly the 13 blocking cases (11 prior + live-agent O17/O18)", () => {
    expect([...BLOCKING_CASE_IDS].sort()).toEqual(
      ["O1", "O11", "O12", "O13", "O17", "O18", "O2", "O3", "O3a", "O4", "O4a", "O5", "O7"],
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
    // O12 included per Paul (m_a918aef3): daemon restart must prove the
    // subscriptions reconnect, not pass via REST-only hydration.
    for (const id of ["O3a", "O4a", "O11", "O12"]) {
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
  labProcessArgs, labFixtureArgs, labDependencyFor, webuiDependencyFor, parseFixtureManifest, resolveFixtureSession, FIXTURE_MANIFEST_PATH, FIXTURE_MANIFEST_VERSION, WEBUI_CASES,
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
  it("maps lab dependencies to Paul's corrected cases (O11=gateway, O12=daemon)", () => {
    expect(labDependencyFor("O11").args).toEqual(["lab-process", "restart", "gateway"]);
    expect(labDependencyFor("O12").args).toEqual(["lab-process", "restart", "daemon"]);
    expect(labDependencyFor("O13").kind).toBe("pactbin2-truncated");
    expect(labDependencyFor("O14").kind).toBe("pactbin2-bitflip");
    expect(labDependencyFor("O17")).toEqual({ cmd: "lab-agent", kind: "codex" });
    expect(labDependencyFor("O18")).toEqual({ cmd: "lab-agent", kind: "claude" });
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

describe("corrected case mapping (O13-O16)", () => {
  const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
  it("O13=truncated (blocking), O14=bitflip, O15=credential, O16=daemon down/up", () => {
    expect(byId.O13.title).toMatch(/Truncated/);
    expect(byId.O13.blocking).toBe(true);
    expect(byId.O13.fixture).toBe("pactbin2-truncated");
    expect(byId.O14.title).toMatch(/Bit-flipped/);
    expect(byId.O14.fixture).toBe("pactbin2-bitflip");
    expect(byId.O15.title).toMatch(/credential/i);
    // Paul (m_a918aef3): O16 stays daemon down/up recovery; session-load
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
    sessions: {
      "pactbin2-truncated": { sessionId: "s_fx1", title: "Truncated fixture", pactPath: "/tmp/nexus-lens-home/lens-data/fx1.pact" },
      "pactbin2-bitflip": { sessionId: "s_fx2", title: "Bitflip fixture", pactPath: "/tmp/nexus-lens-home/lens-data/fx2.pact" },
    },
  });
  it("pins the manifest location and version", () => {
    expect(FIXTURE_MANIFEST_PATH).toBe("/tmp/nexus-lens-home/lab/fixtures.json");
    expect(FIXTURE_MANIFEST_VERSION).toBe(1);
  });
  it("parses a valid manifest and resolves both fixture kinds", () => {
    const m = parseFixtureManifest(good);
    expect(resolveFixtureSession(m, "pactbin2-truncated").sessionId).toBe("s_fx1");
    expect(resolveFixtureSession(m, "pactbin2-bitflip").pactPath).toMatch(/fx2\.pact$/);
  });
  it("rejects bad JSON, wrong version, and incomplete entries", () => {
    expect(() => parseFixtureManifest("{nope")).toThrow(/valid JSON/);
    expect(() => parseFixtureManifest('{"version":2,"sessions":{}}')).toThrow(/version/);
    const m = parseFixtureManifest('{"version":1,"sessions":{"pactbin2-truncated":{"sessionId":"s","title":"t"}}}');
    expect(() => resolveFixtureSession(m, "pactbin2-truncated")).toThrow(/pactPath/);
    expect(() => resolveFixtureSession(m, "pactbin2-bitflip")).toThrow(/no session/);
    expect(() => resolveFixtureSession(m, "pactbin1-old")).toThrow(/unknown fixture kind/);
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
