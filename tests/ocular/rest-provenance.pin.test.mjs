/**
 * RED pins (Maintainer m_54fb80c3, revised m_9e074404 — evidence-driver auth drift).
 *
 * Root cause confirmed on rebuilt run v015-T141729Z: the ocular
 * evidence helper `gatewayGet()` in live-drivers.mjs is an ANONYMOUS fetch
 * aimed at PROTECTED gateway reads (/api/v1/members, /api/v1/threads,
 * thread/DM /history) -> HTTP 401 under default-on edge auth, even though
 * the product sign-in succeeded.
 *
 * Revised contract pinned here (tests-first):
 *   1. `gatewayGet` may target ONLY public paths (/api/v1/health); every
 *      authenticated read is consumed from lab-gated REST provenance rows
 *      written by the plugin's OWN visible calls
 *      ($NEXUS_LAB_ROOT/lab/rest-provenance.jsonl).
 *   2. `gatewayGet` itself stays credential-free — smuggling login/read
 *      credentials into the driver is forbidden.
 *   3. Driver helpers (RED — not exported yet):
 *      - restProvenanceRows(): parsed provenance rows.
 *      - waitForRestProvenance({path, index0, runId, readinessSha256}):
 *        snapshot-then-wait — accepts ONLY rows appended after index0 that
 *        are authenticated:true and carry the run's binding; refuses
 *        foreign-run and anonymous/view-as rows; bounded timeout names the
 *        missing product refresh (never "pick newest stale row").
 *      - combineRoster(whoami, members): human from canonical whoami
 *        (authenticated /members holds agents ONLY — zero-human roster is
 *        valid), agents from members.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DRIVER_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "live-drivers.mjs",
);
const src = fs.readFileSync(DRIVER_PATH, "utf8");
const lines = src.split("\n");

/** Every call line (not the definition) that invokes gatewayGet(...). */
function gatewayGetCallLines() {
  return lines
    .map((text, i) => ({ text, line: i + 1 }))
    .filter(({ text }) => text.includes("gatewayGet("))
    .filter(({ text }) => !text.includes("function gatewayGet"));
}

describe("REST provenance pin: no anonymous protected gateway reads", () => {
  it("gatewayGet call sites target only public paths (/api/v1/health)", () => {
    const offenders = gatewayGetCallLines().filter(
      ({ text }) => !text.includes("/api/v1/health"),
    );
    expect(
      offenders.map(({ line, text }) => `${line}: ${text.trim()}`),
    ).toEqual([]);
  });

  it("gatewayGet stays anonymous — no smuggled credentials", () => {
    const defStart = lines.findIndex((l) => l.includes("function gatewayGet"));
    expect(defStart).toBeGreaterThanOrEqual(0);
    const body = lines.slice(defStart, defStart + 6).join("\n");
    for (const forbidden of ["headers", "Authorization", "Cookie", "credentials", "bearer"]) {
      expect(body).not.toContain(forbidden);
    }
  });
});

// -- revised helper semantics (unit, no runtime) ----------------------------

const BINDING = {
  runId: "v015-prov-test",
  readinessSha256: "feed".repeat(16),
};

function labWith(rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rest-prov-"));
  fs.mkdirSync(path.join(root, "lab"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "lab", "rest-provenance.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
  );
  return root;
}

function row(overrides = {}) {
  return {
    ts: 1,
    path: "/api/v1/members",
    payload: { members: [] },
    authenticated: true,
    ...BINDING,
    ...overrides,
  };
}

async function driverModule() {
  return import("./live-drivers.mjs");
}

describe("REST provenance driver helpers (revised contract)", () => {
  it("exports restProvenanceRows / waitForRestProvenance / combineRoster", async () => {
    const mod = await driverModule();
    expect(typeof mod.restProvenanceRows).toBe("function");
    expect(typeof mod.waitForRestProvenance).toBe("function");
    expect(typeof mod.combineRoster).toBe("function");
  });

  it("waitFor accepts only a NEW row appended after the snapshot index", async () => {
    const mod = await driverModule();
    const stale = row({ ts: 1 });
    const root = labWith([stale]);
    process.env.NEXUS_LAB_ROOT = root;
    const index0 = mod.restProvenanceRows().length; // snapshot BEFORE action
    // Simulate the product's own refresh appending a fresh row.
    fs.appendFileSync(
      path.join(root, "lab", "rest-provenance.jsonl"),
      JSON.stringify(row({ ts: 2, payload: { members: [{ name: "organizer" }] } })) + "\n",
    );
    const got = await mod.waitForRestProvenance({
      path: "/api/v1/members",
      index0,
      ...BINDING,
      timeoutMs: 500,
    });
    expect(got.ts).toBe(2);
  });

  it("waitFor refuses stale-only rows: bounded timeout names the missing product refresh", async () => {
    const mod = await driverModule();
    const root = labWith([row({ ts: 1 })]);
    process.env.NEXUS_LAB_ROOT = root;
    const index0 = mod.restProvenanceRows().length;
    await expect(
      mod.waitForRestProvenance({
        path: "/api/v1/members",
        index0,
        ...BINDING,
        timeoutMs: 250,
      }),
    ).rejects.toThrow(/product refresh/i);
  });

  it("waitFor refuses anonymous/view-as and foreign-run rows", async () => {
    const mod = await driverModule();
    const root = labWith([]);
    process.env.NEXUS_LAB_ROOT = root;
    const index0 = 0;
    fs.appendFileSync(
      path.join(root, "lab", "rest-provenance.jsonl"),
      JSON.stringify(row({ ts: 2, authenticated: false })) + "\n" +
        JSON.stringify(row({ ts: 3, runId: "v015-foreign" })) + "\n",
    );
    await expect(
      mod.waitForRestProvenance({
        path: "/api/v1/members",
        index0,
        ...BINDING,
        timeoutMs: 250,
      }),
    ).rejects.toThrow();
  });

  it("combineRoster: human from whoami, agents from members, zero-human roster valid", async () => {
    const mod = await driverModule();
    const whoami = { name: "host", kind: "human", session_id: "s1" };
    const members = [
      { name: "organizer", kind: "agent" },
      { name: "helper", kind: "agent" },
    ]; // NO human row — authenticated /members holds agents only.
    const roster = mod.combineRoster(whoami, members);
    expect(roster.human.name).toBe("host");
    expect(roster.members.map((m) => m.name).sort()).toEqual(["helper", "organizer"]);
  });

  it("waitFor refuses rows missing the run readinessSha256 (strict equality)", async () => {
    const mod = await driverModule();
    const root = labWith([]);
    process.env.NEXUS_LAB_ROOT = root;
    const missing = row({ ts: 2 });
    delete missing.readinessSha256;
    fs.appendFileSync(
      path.join(root, "lab", "rest-provenance.jsonl"),
      JSON.stringify(missing) + "\n",
    );
    await expect(
      mod.waitForRestProvenance({
        path: "/api/v1/members",
        index0: 0,
        ...BINDING,
        timeoutMs: 250,
      }),
    ).rejects.toThrow(/refused/);
  });

  it("waitFor requires a nonempty readinessSha256 binding up front", async () => {
    const mod = await driverModule();
    const root = labWith([row({ ts: 2 })]);
    process.env.NEXUS_LAB_ROOT = root;
    await expect(
      mod.waitForRestProvenance({
        path: "/api/v1/members",
        index0: 0,
        runId: BINDING.runId,
        timeoutMs: 250,
      }),
    ).rejects.toThrow(/readinessSha256/);
  });

  it("combineRoster admits only exact kind=agent members", async () => {
    const mod = await driverModule();
    const whoami = { name: "host", kind: "human", session_id: "s1" };
    const members = [
      { name: "organizer", kind: "agent" },
      { name: "ghost" }, // missing kind — never an agent
      { name: "watcher", kind: "viewer" }, // unknown kind — never an agent
    ];
    const roster = mod.combineRoster(whoami, members);
    expect(roster.members.map((m) => m.name)).toEqual(["organizer"]);
  });

  // -- durable sender resolution (Maintainer m_757a65ac): human via identities.human,
  //    agents via exact-kind members — resolved from a history payload, not a pin.
  it("resolveDurableSender: human history row resolves via canonical identities.human", async () => {
    const mod = await driverModule();
    const whoami = { name: "host", kind: "human", session_id: "s1" };
    const identities = mod.combineRoster(whoami, [
      { name: "organizer", kind: "agent" },
    ]); // roster members hold agents ONLY — human must NOT come from here
    const historyRow = { from: "host", body: "human turn" };
    const sender = mod.resolveDurableSender(historyRow, identities);
    expect(sender.kind).toBe("human");
    expect(sender.sessionId).toBe("s1");
  });

  it("resolveDurableSender: agent history row resolves via exact-kind member lookup", async () => {
    const mod = await driverModule();
    const whoami = { name: "host", kind: "human", session_id: "s1" };
    const identities = mod.combineRoster(whoami, [
      { name: "organizer", kind: "agent" },
      { name: "helper", kind: "agent" },
    ]);
    const sender = mod.resolveDurableSender({ from: "organizer", body: "reply" }, identities);
    expect(sender.kind).toBe("agent");
    expect(sender.name).toBe("organizer");
  });

  it("resolveDurableSender rejects unknown senders and senderless rows", async () => {
    const mod = await driverModule();
    const whoami = { name: "host", kind: "human", session_id: "s1" };
    const identities = mod.combineRoster(whoami, [{ name: "organizer", kind: "agent" }]);
    expect(() => mod.resolveDurableSender({ from: "ghost" }, identities))
      .toThrow(/neither the canonical human nor an exact-kind agent/);
    expect(() => mod.resolveDurableSender({ body: "no sender" }, identities))
      .toThrow(/no sender name/);
  });

  it("durableRow no longer resolves senders through the member roster alone", async () => {
    expect(src).toContain("resolveDurableSender(row, identities)");
    expect(src).not.toContain(
      'identities.members.find((m) => m.name === row.from)',
    );
  });
});

// -- production call sites implement snapshot-before-action (source pins) ---

describe("REST provenance pin: snapshot-before-action at production call sites", () => {
  it("live-drivers has no index0:0 production call sites", () => {
    const offenders = lines
      .map((text, i) => ({ text, line: i + 1 }))
      .filter(({ text }) => text.includes("index0: 0"));
    expect(
      offenders.map(({ line, text }) => `${line}: ${text.trim()}`),
    ).toEqual([]);
  });

  it("discoverIdentities and durableRow require a captured snapshot index", () => {
    expect(src).toContain(
      "export async function discoverIdentities(cfg, runId, index0)",
    );
    expect(src).toContain(
      "async function durableRow(cfg, lane, target, markerText, identities, expect, index0)",
    );
  });

  it("every durableRow call site passes the per-op snapshot index", () => {
    const calls = lines
      .map((text, i) => ({ text, line: i + 1 }))
      .filter(({ text }) => text.includes("await durableRow("));
    expect(calls.length).toBeGreaterThanOrEqual(5);
    const offenders = calls.filter(({ text }) => !/,\s*index0\)/.test(text));
    expect(
      offenders.map(({ line, text }) => `${line}: ${text.trim()}`),
    ).toEqual([]);
  });

  it("live-plugin captures the identity snapshot BEFORE visible sign-in", () => {
    const pluginSrc = fs.readFileSync(
      path.join(path.dirname(DRIVER_PATH), "live-plugin.mjs"),
      "utf8",
    );
    const snapAt = pluginSrc.indexOf("restProvenanceRows().length");
    const signInAt = pluginSrc.indexOf("await signIn(");
    expect(snapAt).toBeGreaterThanOrEqual(0);
    expect(signInAt).toBeGreaterThanOrEqual(0);
    expect(snapAt).toBeLessThan(signInAt);
    expect(pluginSrc).toContain(
      "discoverIdentities(cfg, cfg.runId, identityIndex0)",
    );
  });
});
