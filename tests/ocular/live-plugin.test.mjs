import { describe, it, expect } from "vitest";
import { LIVE_SURFACES, attributionVerdict, assertLabBinding } from "./live-plugin.mjs";

describe("live-plugin gate spine", () => {
  it("matrix covers every operator-mandated surface", () => {
    const surfaces = LIVE_SURFACES.map((s) => s.surface);
    for (const required of [
      "health-auth", "hydration", "thread-create", "thread-post", "thread-reply",
      "thread-agent-reply", "dm-two-way", "session-prompt-stream", "queued-send",
      "steer", "interrupt-cancel", "compact", "reload-hydration",
      "gateway-reconnect", "daemon-reconnect", "typed-failures",
    ]) expect(surfaces, required).toContain(required);
    expect(new Set(LIVE_SURFACES.map((s) => s.id)).size).toBe(LIVE_SURFACES.length);
  });

  it("attribution: human caller preserved, agent-as-caller refused, agent replies own rows only", () => {
    const ids = { humanId: "h_host", agentId: "a_codex" };
    expect(attributionVerdict({ origin: "human", callerId: "h_host" }, ids).ok).toBe(true);
    expect(attributionVerdict({ origin: "human", callerId: "a_codex" }, ids).ok).toBe(false);
    expect(attributionVerdict({ origin: "agent", authorId: "a_codex" }, ids).ok).toBe(true);
    expect(attributionVerdict({ origin: "agent", authorId: "h_host" }, ids).ok).toBe(false);
    expect(attributionVerdict({ origin: "human" }, ids).ok).toBe(false); // no durable identity
  });

  it("fail-closed lab binding: outside lab refuses", () => {
    expect(() => assertLabBinding({})).toThrow(/OCULAR_LAB=1/);
  });
});

// Hostile-env pins (Maintainer, dm m_316bc6ca + m_b9639d55): hostStateRefused is
// DERIVED — every stateful root a canonical descendant of NEXUS_LAB_ROOT,
// no env gateway/bearer pre-emption, no ambient host Nexus identity vars.
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function labEnv(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "lp-lab-"));
  for (const dir of ["home", "nexus-home", "data", "xdg"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return {
    root,
    env: {
      OCULAR_LAB: "1",
      NEXUS_LAB_ROOT: root,
      NEXUS_V015_RUN_ID: "burn-1",
      NEXUS_V015_READINESS_LEDGER_SHA256: "a".repeat(64),
      HOME: join(root, "home"),
      NEXUS_HOME: join(root, "nexus-home"),
      LENS_DATA_HOME: join(root, "data"),
      XDG_CONFIG_HOME: join(root, "xdg"),
      OCULAR_GATEWAY_URL: "http://127.0.0.1:4100",
      ...overrides,
    },
  };
}

describe("assertLabBinding hostile-env isolation", () => {
  it("accepts a fully lab-contained env and derives hostStateRefused", () => {
    const { env } = labEnv();
    const cfg = assertLabBinding(env);
    expect(cfg.hostStateRefused).toBe(true);
    expect(cfg.nexusEnvKeys).toEqual([
      "NEXUS_HOME",
      "NEXUS_LAB_ROOT",
      "NEXUS_V015_READINESS_LEDGER_SHA256",
      "NEXUS_V015_RUN_ID",
    ]);
  });

  it("refuses HOME/NEXUS_HOME outside the lab root even when LAB_ROOT is /tmp", () => {
    const { env } = labEnv({ HOME: "/home/operator" });
    expect(() => assertLabBinding(env)).toThrow(/HOME=.*escapes|does not exist/);
    const { env: env2 } = labEnv({ NEXUS_HOME: "/home/operator/.nexus" });
    expect(() => assertLabBinding(env2)).toThrow(/NEXUS_HOME/);
  });

  it("refuses symlink ancestry escaping the lab root", () => {
    const { root, env } = labEnv();
    const outside = mkdtempSync(join(tmpdir(), "lp-outside-"));
    symlinkSync(outside, join(root, "sneaky"));
    expect(() =>
      assertLabBinding({ ...env, LENS_DATA_HOME: join(root, "sneaky") }),
    ).toThrow(/escapes NEXUS_LAB_ROOT/);
  });

  it("refuses env gateway/bearer pre-emption of the manual affordance", () => {
    const { env } = labEnv({ LENS_NEXUS_GATEWAY_URL: "http://127.0.0.1:4551" });
    expect(() => assertLabBinding(env)).toThrow(/must be ABSENT/);
    const { env: env2 } = labEnv({ LENS_NEXUS_BEARER: "tok" });
    expect(() => assertLabBinding(env2)).toThrow(/must be ABSENT/);
  });

  it("refuses ambient host Nexus identity/control vars", () => {
    for (const key of ["NEXUS_CLIENT_KEY", "NEXUS_SESSION_ID", "NEXUS_AGENT_ID", "NEXUS_NATIVE_BIN"]) {
      const { env } = labEnv({ [key]: "leak" });
      expect(() => assertLabBinding(env)).toThrow(
        new RegExp(`ambient host Nexus.*${key}`),
      );
    }
  });

  it("refuses a non-loopback gateway in an otherwise contained env", () => {
    const { env } = labEnv({
      OCULAR_GATEWAY_URL: "http://prod.example.com:4100",
    });
    expect(() => assertLabBinding(env)).toThrow(/lab loopback/);
  });
});

describe("live-driver spine", () => {
  it("derives the ws-acceptance human exactly (name [:12], password [:24])", async () => {
    const { labHumanCredentials } = await import("./live-drivers.mjs");
    const { createHash } = await import("node:crypto");
    const digest = createHash("sha256").update("burn-x").digest("hex");
    const creds = labHumanCredentials("burn-x");
    expect(creds.name).toBe(`v015-ws-${digest.slice(0, 12)}`);
    expect(creds.password).toBe(`v015-ws-${digest.slice(0, 24)}`);
  });
});

describe("live-plugin result emission", () => {
  it("buildLivePluginResult round-trips the ROOT validator mirror", async () => {
    const { buildLivePluginResult } = await import("./live-plugin.mjs");
    const { readLivePluginResult } = await import("./aggregate.mjs");
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: joinPath } = await import("node:path");

    const identity = {
      runId: "burn-rt",
      readinessSha256: "c".repeat(64),
      candidateDigest: `sha256:${"d".repeat(64)}`,
    };
    const humanId = "a_s_h1";
    const agentId = "a_s_a1";
    const humanSurfaces = [
      "thread-create", "thread-post", "thread-reply", "dm-two-way",
      "session-prompt-stream", "queued-send", "steer", "interrupt-cancel",
      "compact",
    ];
    const doc = buildLivePluginResult({
      ...identity,
      hostStateRefused: true,
      manualGatewayConfigured: true,
      command: "OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release",
      humanId,
      agentId,
      surfaceResults: LIVE_SURFACES.map((s) => ({ id: s.id, surface: s.surface, status: "PASS" })),
      attributionRows: [
        ...humanSurfaces.map((surface) => ({
          surface, origin: "human", callerId: humanId, targetAgentId: agentId,
        })),
        ...["thread-agent-reply", "dm-two-way"].map((surface) => ({
          surface, origin: "agent", authorId: agentId, targetHumanId: humanId,
        })),
      ],
    });
    const file = joinPath(mkdtempSync(joinPath(tmpdir(), "lp-rt-")), "live-plugin-result.json");
    writeFileSync(file, JSON.stringify(doc));
    // The aggregate's root-mirror accepts the emitted doc verbatim.
    expect(readLivePluginResult(file, identity).humanId).toBe(humanId);

    // candidateBound is DERIVED: any non-PASS surface refuses at build time
    // to keep the raw result honest, never a fabricated bound=true.
    expect(() =>
      buildLivePluginResult({
        ...identity,
        hostStateRefused: true,
        manualGatewayConfigured: true,
        command: "OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release",
        humanId, agentId,
        surfaceResults: LIVE_SURFACES.map((s, i) => ({
          id: s.id, surface: s.surface, status: i === 3 ? "FAIL" : "PASS",
        })),
        attributionRows: [],
      }),
    ).toThrow(/non-PASS|candidateBound/);
  });
});

describe("evidence-only evaluate contract", () => {
  it("live-drivers.mjs contains no action-bearing evaluate", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("./live-drivers.mjs", import.meta.url),
      "utf8",
    );
    // Every evaluate template must be inspection-only: no DOM mutation or
    // focus/selection/click calls may ride an evaluate string.
    const evaluateBodies = [...src.matchAll(/evaluate\(`([\s\S]*?)`\)/g)].map(
      (m) => m[1],
    );
    expect(evaluateBodies.length).toBeGreaterThan(0);
    for (const body of evaluateBodies) {
      expect(body).not.toMatch(
        /\.(select|focus|click|dispatchEvent|submit|blur)\s*\(/,
      );
      expect(body).not.toMatch(/\.value\s*=/);
    }
  });
});

describe("target-agent selection (Researcher m_0edfbe9b)", () => {
  it("chooses a healthy agents.json-bound v015 agent, never offline/unbound rows", async () => {
    const { chooseTargetAgent } = await import("./live-drivers.mjs");
    const bound = [
      { name: "v015-claude", sessionId: "s_c1", agentId: "a_c1" },
      { name: "v015-codex", sessionId: "s_x1", agentId: "a_x1" },
      { name: "v015-offline", sessionId: "s_off", agentId: "a_off" },
    ];
    const members = [
      // Alphabetically first, bound — but OFFLINE: must be skipped.
      { kind: "agent", name: "v015-claude", sessionId: "s_c1", agentId: "a_c1", presence: "offline" },
      // Not in agents.json at all: must be skipped even though healthy.
      { kind: "agent", name: "stray-agent", sessionId: "s_s1", agentId: "a_s1", presence: "online" },
      // The O9 offline fixture (bound, by design never healthy): skipped.
      { kind: "agent", name: "v015-offline", sessionId: "s_off", agentId: "a_off", presence: "offline" },
      // Healthy AND bound with matching sessionId: the target.
      { kind: "agent", name: "v015-codex", sessionId: "s_x1", agentId: "a_x1", presence: "busy" },
    ];
    expect(chooseTargetAgent(members, bound).name).toBe("v015-codex");

    // sessionId mismatch against the binding is a stale roster — refuse.
    const staleMembers = members.map((m) =>
      m.name === "v015-codex" ? { ...m, sessionId: "s_x2" } : m,
    );
    expect(() => chooseTargetAgent(staleMembers, bound)).toThrow(
      /no healthy agents.json-bound/,
    );
  });
});

describe("LP correctness gaps (Researcher m_ee44da61 / m_162d9702)", () => {
  it("stableMemberId canonicalizes agentId ?? identity ?? sessionId and refuses empty", async () => {
    const { stableMemberId } = await import("./live-drivers.mjs");
    expect(stableMemberId({ name: "a", agentId: "a_1" })).toBe("a_1");
    // Live human rows have NO agentId — sessionId is the stable id.
    expect(stableMemberId({ name: "h", sessionId: "s_9" })).toBe("s_9");
    expect(stableMemberId({ name: "x", identity: "id_2" })).toBe("id_2");
    expect(() => stableMemberId({ name: "ghost" })).toThrow(/no stable id/);
  });

  it("agents.json OBJECT form (canonical producer, incl offline) parses in both consumers", async () => {
    const { parseAgentsManifest } = await import("./helpers.mjs");
    const canonical = JSON.stringify({
      runId: "burn-1",
      agents: {
        codex: { name: "v015-codex", sessionId: "s_x1", agentId: "a_x1" },
        claude: { name: "v015-claude", sessionId: "s_c1", agentId: "a_x2" },
        offline: { name: "v015-offline", sessionId: "s_off", agentId: "a_off" },
      },
    });
    expect(parseAgentsManifest(canonical, "codex").sessionId).toBe("s_x1");
    expect(parseAgentsManifest(canonical, "claude").sessionId).toBe("s_c1");

    const { chooseTargetAgent, agentsManifestEntries } = await import("./live-drivers.mjs");
    const entries = agentsManifestEntries(JSON.parse(canonical));
    const members = [
      { kind: "agent", name: "v015-offline", sessionId: "s_off", agentId: "a_off", presence: "offline" },
      { kind: "agent", name: "v015-codex", sessionId: "s_x1", agentId: "a_x1", presence: "online" },
    ];
    expect(chooseTargetAgent(members, entries).name).toBe("v015-codex");
  });

  it("no tautological waits or action-bearing evaluates in the driver source", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./live-drivers.mjs", import.meta.url), "utf8");
    expect(src).not.toMatch(/\|\|\s*true\b/); // LP16's old always-true wait
  });

  it("shot() writes diagnostics under $NEXUS_LAB_ROOT/lab, never the canonical run tree", async () => {
    const { Driver } = await import("./live-drivers.mjs");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: joinPath } = await import("node:path");
    const labRoot = mkdtempSync(joinPath(tmpdir(), "lp-shot-"));
    const prev = process.env.NEXUS_LAB_ROOT;
    process.env.NEXUS_LAB_ROOT = labRoot;
    try {
      const driver = new Driver(
        { screenshot: async () => Buffer.from("jpg") },
        { evidenceDir: joinPath(labRoot, "evidence", "burn-1") },
      );
      const file = await driver.shot("probe");
      expect(file.startsWith(joinPath(labRoot, "lab"))).toBe(true);
      expect(file.includes("/evidence/")).toBe(false);
    } finally {
      process.env.NEXUS_LAB_ROOT = prev;
    }
  });
});

describe("Worker's consolidated LP correction (m_555cc1d2)", () => {
  it("progressive growth: single/flat paints reject, streamed growth passes", async () => {
    const { assertProgressiveGrowth } = await import("./live-drivers.mjs");
    expect(() => assertProgressiveGrowth([900])).toThrow(/incremental/);
    expect(() => assertProgressiveGrowth([500, 500, 500])).toThrow(/incremental/);
    expect(assertProgressiveGrowth([100, 340, 900])).toBe(true);
  });

  it("queue lifecycle: appeared-only (old optimistic) rejects; full lifecycle passes", async () => {
    const { assertQueueLifecycle } = await import("./live-drivers.mjs");
    expect(() =>
      assertQueueLifecycle({ appeared: true, removed: false, completed: false }),
    ).toThrow(/queue/);
    expect(
      assertQueueLifecycle({ appeared: true, removed: true, completed: true }),
    ).toBe(true);
  });

  it("provenance delta: zero backend rows reject; foreign run binding rejects; bound receipt passes", async () => {
    const { provenanceDelta } = await import("./live-drivers.mjs");
    const binding = { runId: "burn-1", readinessSha256: "a".repeat(64) };
    const mk = (over = {}) => ({
      t: "input", session: "helper", seq: 5,
      clientMessageId: "lens:nexus:helper:x1",
      runId: binding.runId, readinessSha256: binding.readinessSha256,
      ...over,
    });
    // Zero new persisted rows = zero backend completion — the old painted
    // predicates would have passed here; the gate must reject.
    expect(() => provenanceDelta([], [], binding)).toThrow(/no new persisted/);
    expect(() =>
      provenanceDelta([], [mk({ runId: "other" })], binding),
    ).toThrow(/foreign run/);
    const out = provenanceDelta([], [mk(), mk({ clientMessageId: null, seq: 6 })], binding);
    expect(out.added).toBe(2);
    expect(out.inputReceipts).toBe(1);
  });

  it("provenance delta: missing/invalid expected readiness and missing/mismatched row readiness all reject", async () => {
    // Maintainer m_4f5f9c89: a fresh observe row with a missing readinessSha256 —
    // exactly the preserved-lab process shape — must never correlate, and a
    // caller without a valid expected readiness must be refused up front.
    const { provenanceDelta } = await import("./live-drivers.mjs");
    const binding = { runId: "burn-1", readinessSha256: "a".repeat(64) };
    const mk = (over = {}) => ({
      t: "input", session: "helper", seq: 5,
      clientMessageId: "lens:nexus:helper:x1",
      runId: binding.runId, readinessSha256: binding.readinessSha256,
      ...over,
    });
    // Expected readiness absent / malformed: reject before any row logic.
    expect(() => provenanceDelta([], [mk()], { runId: "burn-1" })).toThrow(/readiness/);
    expect(() =>
      provenanceDelta([], [mk()], { runId: "burn-1", readinessSha256: "a".repeat(63) }),
    ).toThrow(/readiness/);
    expect(() =>
      provenanceDelta([], [mk()], { runId: "burn-1", readinessSha256: "g".repeat(64) }),
    ).toThrow(/readiness/);
    // Fresh row missing its readiness binding: reject (was silently accepted).
    expect(() =>
      provenanceDelta([], [mk({ readinessSha256: undefined })], binding),
    ).toThrow(/foreign run/);
    // Fresh row bound to a different readiness: reject.
    expect(() =>
      provenanceDelta([], [mk({ readinessSha256: "b".repeat(64) })], binding),
    ).toThrow(/foreign run/);
    // Exact equality still passes.
    expect(provenanceDelta([], [mk()], binding).added).toBe(1);
  });

  it("attribution rows require an explicit durable caller — no fallback synthesis", async () => {
    const { humanRow, agentRow } = await import("./live-drivers.mjs");
    const identities = {
      human: { name: "h", sessionId: "s_h" },
      agent: { name: "a", agentId: "a_a", sessionId: "s_a" },
    };
    expect(() => humanRow(identities, "thread-post")).toThrow(/durable caller/);
    expect(humanRow(identities, "thread-post", "s_h").callerId).toBe("s_h");
    expect(() => agentRow(identities, "dm-two-way")).toThrow(/durable author/);
  });

  it("chooseTargetAgent also requires manifest agentId equality", async () => {
    const { chooseTargetAgent } = await import("./live-drivers.mjs");
    const bound = [{ name: "v015-codex", sessionId: "s_x1", agentId: "a_x1" }];
    const ok = [{ kind: "agent", name: "v015-codex", sessionId: "s_x1", agentId: "a_x1", presence: "online" }];
    expect(chooseTargetAgent(ok, bound).agentId).toBe("a_x1");
    const wrongAgentId = [{ ...ok[0], agentId: "a_x9" }];
    expect(() => chooseTargetAgent(wrongAgentId, bound)).toThrow(/no healthy/);
    const unboundAgentId = [{ ...ok[0] }];
    expect(() => chooseTargetAgent(unboundAgentId, [{ name: "v015-codex", sessionId: "s_x1" }])).toThrow(/no healthy/);
  });

  it("manifest run binding: foreign runId/readiness/candidate refuse", async () => {
    const { assertManifestBinding } = await import("./live-drivers.mjs");
    const cfg = {
      runId: "burn-1",
      readinessSha256: "a".repeat(64),
      candidateDigest: `sha256:${"b".repeat(64)}`,
    };
    expect(assertManifestBinding({ runId: "burn-1" }, cfg)).toBe(true);
    expect(() => assertManifestBinding({ runId: "other" }, cfg)).toThrow(/foreign runId/);
    expect(() =>
      assertManifestBinding({ runId: "burn-1", readinessSha256: "f".repeat(64) }, cfg),
    ).toThrow(/foreign readiness/);
    expect(() =>
      assertManifestBinding({ runId: "burn-1", candidateDigest: "sha256:bad" }, cfg),
    ).toThrow(/foreign candidate/);
  });
});

describe("selector contract vs the real UI affordances (Researcher m_fe1f6dee)", () => {
  const read = async (rel) => {
    const { readFileSync } = await import("node:fs");
    return readFileSync(new URL(rel, import.meta.url), "utf8");
  };

  it("ground truth: every affordance the drivers depend on exists in the UI source", async () => {
    const modal = await read("../../plugins/lens.nexus/ui/components/NewChannelModal.tsx");
    expect(modal).toContain('id="nx-new-channel-name"');
    const railSection = await read("../../plugins/lens.nexus/ui/components/RailSection.tsx");
    expect(railSection).toContain('aria-label="New channel"');
    const msg = await read("../../plugins/lens.nexus/ui/channelMessage.tsx");
    expect(msg).toContain('aria-label="Reply to message"');
    const css = await read("../../plugins/lens.nexus/ui/nexus.css");
    expect(css).toMatch(/\.nxw-row:hover \.nxw-actions/);
    const composer = await read("../../src/ui/features/chat/composer/ComposerInput.tsx");
    expect(composer).toContain('"Steer message"');
    expect(composer).toContain('aria-label="Stop"');
    expect(composer).toContain('submitLabel = "Send"');
  });

  it("composer sends click the icon affordance by aria-label, never by button text", async () => {
    const src = await read("./live-drivers.mjs");
    // The submit control is an icon-only IconButton (ArrowUp) — its
    // textContent is EMPTY, so any text-based "Send" click times out.
    expect(src).not.toMatch(/clickText\(\s*"button",\s*"Send"/);
    expect(src).toContain('button[aria-label="Send"]');
  });

  it("LP3 targets the real #nx-new-channel-name input and the New channel control", async () => {
    const src = await read("./live-drivers.mjs");
    // Real placeholder is "e.g. backend" — a placeholder*= guess never matches.
    expect(src).not.toContain('placeholder*="channel"');
    expect(src).toContain("#nx-new-channel-name");
    expect(src).toContain('button[aria-label="New channel"]');
  });

  it("opens the Nexus chooser through Context Explorer and the visible New pane picker", async () => {
    const src = await read("./live-drivers.mjs");
    // Once the dashboard is active, the first button whose text contains
    // "Nexus" is the Context Explorer chip (for example, "⌥ Nexus").  A
    // broad text click therefore opens core Context, not nexus-context.
    expect(src).not.toContain('clickText("button", "Nexus", { contains: true })');
    expect(src).toContain('button[title="Open Context Explorer"]');
    expect(src).toContain('button[aria-label="New pane"]');
    expect(src).toContain("button.lens-new-pane-card");
    expect(src).toContain(".lens-new-pane-card-label");
    expect(src).toContain('[data-testid="nexus-chat-chooser"]');
  });

  it("pins and activates the exact Nexus extension rail before using rail controls", async () => {
    const src = await read("./live-drivers.mjs");
    // Opening the main Nexus surface from Extensions does not activate the
    // extension-owned rail.  The human path must pin the Nexus row itself,
    // activate its newly visible spine button, and wait for the real rail.
    expect(src).toContain(".lens-rail-nav-item-row");
    expect(src).toContain(".lens-rail-item-mid");
    expect(src).toContain('button[aria-label="Pin extension"]');
    expect(src).toContain('button[aria-label="Nexus"]');
    expect(src).toContain('[data-testid="nexus-rail"]');
  });

  it("LP5 hovers the row to reveal the actions bar, then clicks Reply to message by aria-label", async () => {
    const src = await read("./live-drivers.mjs");
    // The Reply control paints "↩" — its textContent never contains "Reply",
    // and .nxw-actions is display:none until .nxw-row:hover.
    expect(src).not.toMatch(/rectByText\(\s*"button",\s*"Reply"/);
    expect(src).toContain('button[aria-label="Reply to message"]');
    expect(src).toMatch(/\.hover\(/);
    const cdp = await read("./cdp.mjs");
    expect(cdp).toContain('"mouseMoved"');
  });

  it("LP9 queues with the real keyboard affordance — the forked in-flight click would steer", async () => {
    const src = await read("./live-drivers.mjs");
    // During an active turn the visible composer action forks to Steer;
    // queueing is Ctrl/Cmd+Shift+Enter, a keyboard affordance.
    expect(src).toMatch(/pressEnter\(\{ ctrl: true, shift: true \}\)/);
    const cdp = await read("./cdp.mjs");
    expect(cdp).toMatch(/modifiers/);
  });

  it("LP10/LP11 read the active-turn controls by aria-label, never painted text", async () => {
    const src = await read("./live-drivers.mjs");
    expect(src).not.toContain('textContent.includes("Steer message")');
    // The fork control's accessible name depends on the agent's reported
    // steerCapability: harness/claude AND harness/codex report
    // InterruptAndSend (harness.rs:142 in both), so the burn will most
    // likely paint "Interrupt & send message"; only codex's app-server
    // transport reports NativeSteer ("Steer message"). The driver must
    // accept BOTH accessible names of the same visible control.
    expect(src).toContain('button[aria-label="Steer message"]');
    expect(src).toContain('button[aria-label="Interrupt & send message"]');
    expect(src).toContain('button[aria-label="Stop"]');
    expect(src).not.toMatch(/textContent\.trim\(\) === "Send"/);
  });
});

describe("canonical attribution rows (Researcher m_f1d3508d)", () => {
  const human = { name: "v015-human", sessionId: "s_hum", kind: "human" };
  const agent = { name: "v015-claude", sessionId: "s_agent", agentId: "a_1" };
  const identities = { human, agent, members: [human, agent] };

  it("LP3: exactly one action=thread.create row, from=human + session_id, no agent id", async () => {
    const { threadCreateAttribution } = await import("./live-drivers.mjs");
    const good = {
      action: "thread.create", from: "v015-human", sessionId: "s_hum",
      body: JSON.stringify({ action: "thread.create", thread: "lp3-x", members: ["v015-claude"] }),
    };
    expect(threadCreateAttribution([good], identities)).toBe("s_hum");
    // missing row
    expect(() => threadCreateAttribution([], identities)).toThrow(/thread.create/);
    // duplicate rows are NOT canonical
    expect(() => threadCreateAttribution([good, { ...good }], identities)).toThrow(/exactly one/i);
    // wrong caller: an agent-authored row carries agent id + agent from
    expect(() =>
      threadCreateAttribution(
        [{ ...good, from: "v015-claude", agentId: "a_1", sessionId: "s_agent" }],
        identities,
      ),
    ).toThrow(/human/i);
    // human name but foreign session — identity must be session-stable
    expect(() =>
      threadCreateAttribution([{ ...good, sessionId: "s_other" }], identities),
    ).toThrow(/session/i);
    // human caller must carry NO agent id
    expect(() =>
      threadCreateAttribution([{ ...good, agentId: "a_1" }], identities),
    ).toThrow(/agent/i);
  });

  it("session ops: caller identity comes from a NEW completed command.receipt PROVENANCE row, never assumed", async () => {
    // The agent-session WebSocket is owned by the Python ObserveReader —
    // renderer CDP sees NONE of its frames (Maintainer m_647f2264). The only
    // honest source is the backend's evidence JSONL delta.
    const { receiptAttribution } = await import("./live-drivers.mjs");
    const row = {
      direction: "recv", t: "command.receipt", session: "v015-claude",
      commandKind: "harness.prompt", clientId: "lens:nexus:x:1",
      sessionId: "s_agent", state: "completed",
      callerId: "s_hum", callerKind: "human", callerName: "v015-human",
      callerSessionId: "s_hum", revision: 1, seq: 9, runId: "burn-1",
    };
    const opts = {
      clientMessageId: "lens:nexus:x:1", kinds: ["harness.prompt"],
      sessionId: "s_agent", identities,
    };
    expect(receiptAttribution([row], opts)).toBe("s_hum");
    // missing receipt (empty delta = zero backend completion)
    expect(() => receiptAttribution([], opts)).toThrow(/receipt/i);
    // running-only transitions are NEVER a completed receipt
    expect(() =>
      receiptAttribution([{ ...row, t: "command.transition", state: "running" }], opts),
    ).toThrow(/receipt/i);
    expect(() => receiptAttribution([{ ...row, state: "running" }], opts)).toThrow(/receipt/i);
    // a sent-direction record is our envelope, not the durable completion
    expect(() => receiptAttribution([{ ...row, direction: "sent" }], opts)).toThrow(/receipt/i);
    // caller mismatch: agent-attributed receipt refuses
    expect(() =>
      receiptAttribution(
        [{ ...row, callerName: "v015-claude", callerAgentId: "a_1", callerSessionId: "s_agent", callerId: "a_1" }],
        opts,
      ),
    ).toThrow(/caller/i);
    // kind mismatch (a steer receipt cannot vouch for a prompt)
    expect(() =>
      receiptAttribution([{ ...row, commandKind: "harness.steer" }], opts),
    ).toThrow(/receipt/i);
    // wrong commanded session
    expect(() => receiptAttribution([{ ...row, sessionId: "s_other" }], opts)).toThrow(/receipt/i);
    // clientMessageId is exact when known
    expect(() => receiptAttribution([{ ...row, clientId: "other" }], opts)).toThrow(/receipt/i);
    // CDP-shaped data (renderer wsFrames capture) can NEVER pass — the
    // renderer structurally cannot see the Python-owned session socket.
    expect(() =>
      receiptAttribution(
        [{ dir: "recv", wallTs: 2000, payload: JSON.stringify(row) }],
        opts,
      ),
    ).toThrow(/receipt/i);
  });

  it("sent envelopes: exact clientMessageId from the recorded send boundary, exactly one per delta", async () => {
    const { sentClientMessageId } = await import("./live-drivers.mjs");
    const sent = {
      direction: "sent", t: "interrupt", session: "v015-claude",
      clientMessageId: "int-9", runId: "burn-1",
    };
    expect(sentClientMessageId([sent], { type: "interrupt" })).toBe("int-9");
    expect(() => sentClientMessageId([], { type: "interrupt" })).toThrow(/exactly one/i);
    expect(() =>
      sentClientMessageId([sent, { ...sent, clientMessageId: "int-10" }], { type: "interrupt" }),
    ).toThrow(/exactly one/i);
    // recv rows and CDP-shaped frames never count as our envelope
    expect(() =>
      sentClientMessageId([{ ...sent, direction: "recv" }], { type: "interrupt" }),
    ).toThrow(/exactly one/i);
    expect(() =>
      sentClientMessageId(
        [{ dir: "sent", payload: JSON.stringify(sent) }],
        { type: "interrupt" },
      ),
    ).toThrow(/exactly one/i);
  });

  it("driver source: stale thread.added seam gone; no fabricated or CDP-sourced session callers", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./live-drivers.mjs", import.meta.url), "utf8");
    expect(src).not.toContain("thread.added");
    expect(src).not.toContain("addedBy");
    // LP8-LP12 must derive callerId from the persisted receipt, never assume
    // the intended human.
    expect(src).not.toMatch(/humanRow\(identities,\s*"[^"]+",\s*stableMemberId\(identities\.human\)\)/);
    // ...and never from renderer CDP frame capture (structurally blind to
    // the Python-owned session socket).
    expect(src).not.toContain("wsFrames");
    for (const kind of ["harness.prompt", "harness.steer", "harness.interrupt", "harness.compact"]) {
      expect(src).toContain(kind);
    }
  });
});

describe("LP12 compact binding (Worker via Researcher m_8d4c1813)", () => {
  const human = { name: "v015-human", sessionId: "s_hum", kind: "human" };
  const agent = { name: "v015-claude", sessionId: "s_agent", agentId: "a_1" };
  const identities = { human, agent, members: [human, agent] };

  it("sentCommandId: exactly one sent compact command envelope in the delta", async () => {
    const { sentCommandId } = await import("./live-drivers.mjs");
    const sent = {
      direction: "sent", t: "command", name: "compact",
      clientCommandId: "cmd-ev-1", session: "v015-claude", runId: "burn-1",
    };
    expect(sentCommandId([sent], { name: "compact" })).toBe("cmd-ev-1");
    expect(() => sentCommandId([], { name: "compact" })).toThrow(/exactly one/i);
    expect(() =>
      sentCommandId([sent, { ...sent, clientCommandId: "cmd-ev-2" }], { name: "compact" }),
    ).toThrow(/exactly one/i);
    // other commands and recv rows never count
    expect(() =>
      sentCommandId([{ ...sent, name: "commands.list" }], { name: "compact" }),
    ).toThrow(/exactly one/i);
    expect(() =>
      sentCommandId([{ ...sent, direction: "recv" }], { name: "compact" }),
    ).toThrow(/exactly one/i);
  });

  it("an unrelated fresh completed compact receipt can NEVER satisfy LP12", async () => {
    const { receiptAttribution } = await import("./live-drivers.mjs");
    const unrelated = {
      direction: "recv", t: "command.receipt", commandKind: "harness.compact",
      clientId: "someone-elses-compact", sessionId: "s_agent",
      state: "completed", callerId: "s_hum", callerKind: "human",
      callerName: "v015-human", callerSessionId: "s_hum", revision: 1, seq: 3,
    };
    // Bound to OUR exact clientCommandId, the unrelated receipt refuses even
    // though it is fresh, completed, right kind, right session, right caller.
    expect(() =>
      receiptAttribution([unrelated], {
        clientMessageId: "cmd-ev-1", kinds: ["harness.compact"],
        sessionId: "s_agent", identities,
      }),
    ).toThrow(/receipt/i);
    expect(
      receiptAttribution([{ ...unrelated, clientId: "cmd-ev-1" }], {
        clientMessageId: "cmd-ev-1", kinds: ["harness.compact"],
        sessionId: "s_agent", identities,
      }),
    ).toBe("s_hum");
  });

  it("LP12 driver binds the receipt to the sent compact command, never null", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./live-drivers.mjs", import.meta.url), "utf8");
    expect(src).toMatch(/sentCommandId\(/);
    // The compact receipt lookup must carry the exact bound id.
    expect(src).toMatch(/clientMessageId: cid,\s*kinds: \["harness\.compact"\]/);
    expect(src).not.toContain("no composer clientMessageId");
  });
});
