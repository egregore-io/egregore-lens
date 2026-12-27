// LP1-LP16 visible-control drivers (Maintainer m_c657afb7/m_53c37663/m_d3f2397a).
// Every driver exercises the REAL plugin UI via CDP mouse/keyboard against
// the candidate gateway selected through the visible manual Gateway
// affordance and authenticated through the visible Wizard. evaluate() is
// INSPECTION ONLY — locating visible elements and reading painted state;
// no store/plugin/bridge invocation may cause an action. Durable reads
// (gateway HTTP GETs) are evidence, never drivers.
import { connectPage } from "./cdp.mjs";
import { sha256Hex } from "./helpers.mjs";
import fs from "node:fs";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** ws-acceptance credential derivation (nexus-v015-ws-acceptance:2519-2520).
 * The password is derived in-process and NEVER written to evidence. */
export function labHumanCredentials(runId) {
  const digest = sha256Hex(Buffer.from(runId, "utf8"));
  return {
    name: `v015-ws-${digest.slice(0, 12)}`,
    password: `v015-ws-${digest.slice(0, 24)}`,
  };
}

/** Canonical stable id (Maintainer m_ee44da61): live HUMAN member rows carry no
 * agentId — the session id is the durable principal id. Never emit empty. */
export function stableMemberId(member) {
  const id = member?.agentId ?? member?.identity ?? member?.sessionId;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`member ${member?.name ?? "<unnamed>"} has no stable id`);
  }
  return id;
}

/** Canonical agents.json entries: producer writes .agents as an OBJECT keyed
 * codex/claude/offline; legacy array accepted (Maintainer m_162d9702). */
export function agentsManifestEntries(doc) {
  const raw = Array.isArray(doc) ? doc : doc?.agents;
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Object.values(raw)
      : [];
  if (entries.length === 0) throw new Error("lab agents.json lists no agents");
  return entries;
}

export async function attach(cfg) {
  const page = await connectPage(cfg.cdpUrl, {});
  return new Driver(page, cfg);
}

export class Driver {
  constructor(page, cfg) {
    this.page = page;
    this.cfg = cfg;
    this.attributionRows = [];
    this.shots = [];
  }

  async shot(name) {
    // Diagnostics live OUTSIDE the canonical run tree — the final validator
    // enforces exact declared inventory and no gate owns these images
    // (Maintainer m_ee44da61 gap 6).
    const dir = path.join(process.env.NEXUS_LAB_ROOT ?? this.cfg.evidenceDir, "lab", "live-plugin");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.jpg`);
    fs.writeFileSync(file, await this.page.screenshot());
    this.shots.push(file);
    return file;
  }

  /** Center of the first VISIBLE element matching selector — inspection. */
  async rect(selector) {
    return this.page.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((e) => e.getBoundingClientRect().width > 0);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
  }

  async rectByText(tag, text, { contains = false } = {}) {
    return this.page.evaluate(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(tag)})];
      const el = els.find((e) => {
        const t = e.textContent.trim();
        const hit = ${contains}
          ? t.includes(${JSON.stringify(text)})
          : t === ${JSON.stringify(text)};
        return hit && e.getBoundingClientRect().width > 0;
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
  }

  async click(selector) {
    const box = await this.rect(selector);
    if (!box) throw new Error(`not visible: ${selector}`);
    await this.page.click(box.x, box.y);
  }

  async clickText(tag, text, opts) {
    const box = await this.rectByText(tag, text, opts);
    if (!box) throw new Error(`not visible: <${tag}> "${text}"`);
    await this.page.click(box.x, box.y);
  }

  async type(text) {
    await this.page.typeText(text);
  }

  /** Poll a painted condition — inspection only, bounded. */
  async waitFor(expression, ms, label) {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.page.evaluate(expression)) return;
      if (Date.now() > end) throw new Error(`timeout: ${label}`);
      await sleep(400);
    }
  }

  async waitForText(text, ms, label = `text "${text}"`) {
    await this.waitFor(
      `document.body.textContent.includes(${JSON.stringify(text)})`,
      ms,
      label,
    );
  }

  recordAttribution(row) {
    this.attributionRows.push(row);
  }
}

/** Read-only gateway evidence read (never a driver). */
export async function gatewayGet(cfg, apiPath) {
  const response = await fetch(new URL(apiPath, cfg.gatewayUrl));
  if (!response.ok) throw new Error(`${apiPath} -> HTTP ${response.status}`);
  return response.json();
}

/** REST provenance rows written by the plugin's OWN authenticated reads
 * ($NEXUS_LAB_ROOT/lab/rest-provenance.jsonl). Evidence-only: the driver
 * consumes these instead of fetching protected gateway paths itself. */
export function restProvenanceRows() {
  const file = path.join(process.env.NEXUS_LAB_ROOT ?? "", "lab", "rest-provenance.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Snapshot-then-wait (Maintainer m_9e074404): accept ONLY rows appended after
 * index0 that are authenticated:true and carry this run's binding.
 * Anonymous/view-as and foreign-run rows are refused (never accepted), and
 * the bounded timeout names the missing product refresh — the driver never
 * picks a newest stale row. */
export async function waitForRestProvenance({
  path: apiPath,
  index0 = 0,
  runId,
  readinessSha256,
  timeoutMs = 30000,
  accept,
}) {
  if (typeof readinessSha256 !== "string" || readinessSha256.length === 0) {
    throw new Error("waitForRestProvenance requires the run readinessSha256 binding");
  }
  const deadline = Date.now() + timeoutMs;
  let refused = 0;
  for (;;) {
    const fresh = restProvenanceRows().slice(index0);
    for (const row of fresh) {
      if (row.path !== apiPath) continue;
      if (row.authenticated !== true) { refused += 1; continue; } // anonymous/view-as
      if (row.runId !== runId) { refused += 1; continue; } // foreign run
      if (row.readinessSha256 !== readinessSha256) {
        refused += 1; // missing OR foreign readiness binding — strict equality
        continue;
      }
      if (accept && !accept(row)) continue;
      return row;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `no product refresh wrote an accepted authenticated ${apiPath} ` +
          `rest-provenance row within ${timeoutMs}ms` +
          (refused ? ` (${refused} anonymous/foreign row(s) refused)` : ""),
      );
    }
    await sleep(250);
  }
}

/** Roster (revised m_9e074404): the human principal comes ONLY from the
 * canonical authenticated whoami; /members holds agents — a zero-human
 * members payload is valid and never an error. */
export function combineRoster(whoami, members) {
  if (!whoami || whoami.kind !== "human" || !whoami.name) {
    throw new Error("canonical whoami did not identify a human principal");
  }
  const list = Array.isArray(members) ? members : (members?.members ?? []);
  return {
    human: { ...whoami, sessionId: whoami.sessionId ?? whoami.session_id },
    members: list.filter((m) => m?.kind === "agent"), // exact kind only — unknown/missing kinds are never agents
  };
}

/** Durable sender resolution (Maintainer m_757a65ac): /members holds agents ONLY,
 * so the human principal can NEVER be resolved from the member roster. A
 * history row from the human resolves via the canonical identities.human;
 * anything else resolves via exact-kind agent member lookup. */
export function resolveDurableSender(row, identities) {
  const from = row?.from;
  if (!from) throw new Error("durable row carries no sender name");
  if (identities?.human?.name === from) return identities.human;
  const agent = (identities?.members ?? []).find(
    (m) => m?.kind === "agent" && m.name === from,
  );
  if (!agent) {
    throw new Error(
      `durable sender "${from}" is neither the canonical human nor an exact-kind agent member`,
    );
  }
  return agent;
}

/** Streamed reply proof (Reviewer m_555cc1d2 #3): a single final paint or a
 * flat repaint is NOT a progressive stream — require >= 2 strict growths. */
export function assertProgressiveGrowth(samples) {
  let growths = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i] > samples[i - 1]) growths += 1;
  }
  if (samples.length < 3 || growths < 2) {
    throw new Error(
      `no incremental assistant growth: samples=[${samples.join(",")}]`,
    );
  }
  return true;
}

/** Queued-send proof: the visible queue state must APPEAR, be REMOVED, and
 * the queued turn must COMPLETE — appeared-only was a false-PASS. */
export function assertQueueLifecycle({ appeared, removed, completed }) {
  if (!appeared || !removed || !completed) {
    throw new Error(
      `queue lifecycle incomplete: appeared=${appeared} removed=${removed} completed=${completed}`,
    );
  }
  return true;
}

/** Canonical persisted observe frames for a session — the backend's
 * evidence-only provenance JSONL ($NEXUS_LAB_ROOT/lab/observe-provenance.jsonl). */
export function readProvenance(session) {
  const file = path.join(process.env.NEXUS_LAB_ROOT ?? "", "lab", "observe-provenance.jsonl");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((row) => row && row.session === session);
}

/** New persisted rows across a turn, run-binding enforced: zero backend
 * completion REJECTS (painted-only can never pass), and any foreign-run row
 * REJECTS the whole correlate. */
export function provenanceDelta(before, after, { runId, readinessSha256 }) {
  // Maintainer m_4f5f9c89: correlation without a valid expected readiness — or
  // against a fresh row missing its readiness binding — is unbound evidence
  // (exactly the preserved-lab process shape). Require a valid 64-hex
  // expected sha up front and EXACT row equality; missing/mismatch reject.
  if (typeof readinessSha256 !== "string" || !/^[0-9a-f]{64}$/.test(readinessSha256)) {
    throw new Error("provenanceDelta requires a valid 64-hex expected readinessSha256");
  }
  const added = after.length - before.length;
  if (added <= 0) {
    throw new Error("no new persisted observe frames — zero backend completion");
  }
  const fresh = after.slice(before.length);
  for (const row of fresh) {
    if (row.runId !== runId || row.readinessSha256 !== readinessSha256) {
      throw new Error(`foreign run binding in persisted frame (runId=${row.runId})`);
    }
  }
  const inputReceipts = fresh.filter(
    (row) => typeof row.clientMessageId === "string" && row.clientMessageId.startsWith("lens:nexus:"),
  ).length;
  return { added, inputReceipts };
}

/** agents.json run binding: a foreign manifest can never select the target. */
export function assertManifestBinding(doc, cfg) {
  if (doc?.runId !== undefined && doc.runId !== cfg.runId) {
    throw new Error(`agents.json carries a foreign runId (${doc.runId})`);
  }
  if (doc?.readinessSha256 !== undefined && doc.readinessSha256 !== cfg.readinessSha256) {
    throw new Error("agents.json carries a foreign readiness binding");
  }
  const digest = cfg.candidateDigest ?? process.env.NEXUS_V015_CANDIDATE_DIGEST;
  if (doc?.candidateDigest !== undefined && digest && doc.candidateDigest !== digest) {
    throw new Error("agents.json carries a foreign candidate binding");
  }
  return true;
}

/** Pick the LP target agent: HEALTHY (live presence) and bound in the lab's
 * agents.json with a MATCHING sessionId — never the first-alphabetical row
 * (Maintainer m_0edfbe9b: O9 binds an intentionally-offline fixture agent before
 * LP runs, and stale/stray roster rows must never become the target).
 * Deterministic among the healthy bound set: first by name. */
export function chooseTargetAgent(members, boundEntries) {
  const bound = new Map(
    boundEntries
      .filter((entry) => entry && typeof entry.name === "string")
      .map((entry) => [entry.name, entry]),
  );
  const healthy = members
    .filter(
      (m) =>
        m.kind === "agent" &&
        m.name &&
        (m.presence === "online" || m.presence === "busy") &&
        bound.has(m.name) &&
        bound.get(m.name).sessionId === m.sessionId &&
        // Full identity triple (Reviewer m_555cc1d2 #2): the manifest must bind
        // the agentId as well — name+sessionId alone can alias a stub row.
        typeof bound.get(m.name).agentId === "string" &&
        bound.get(m.name).agentId === m.agentId,
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  if (healthy.length === 0) {
    throw new Error(
      "no healthy agents.json-bound v015 agent on the candidate bus",
    );
  }
  return healthy[0];
}

/** Discover the sole lab human + the target agent from the CANDIDATE bus.
 * Never invent identity (Maintainer m_2715439a): the run's human must already
 * exist (ws-acceptance created it) and its name must match the derivation.
 * The target agent must be healthy AND bound in the lab agents.json. */
export async function discoverIdentities(cfg, runId, index0) {
  if (!Number.isInteger(index0) || index0 < 0) {
    throw new Error(
      "discoverIdentities requires the identity snapshot index captured BEFORE visible sign-in",
    );
  }
  // Revised (Maintainer m_9e074404): never an anonymous driver fetch. The plugin's
  // OWN visible reads (whoami on sign-in, members rail refresh) write the
  // lab-gated rows; the driver only consumes them. Human identity comes from
  // canonical whoami — authenticated /members holds agents ONLY.
  const binding = { runId: cfg.runId ?? runId, readinessSha256: cfg.readinessSha256 };
  const whoamiRow = await waitForRestProvenance({ path: "/api/v1/whoami", index0, ...binding });
  const membersRow = await waitForRestProvenance({ path: "/api/v1/members", index0, ...binding });
  const roster = combineRoster(whoamiRow.payload, membersRow.payload);
  const members = roster.members;
  const expected = labHumanCredentials(runId).name;
  if (roster.human.name !== expected) {
    throw new Error(
      `canonical whoami "${roster.human.name}" is not the ws-acceptance principal "${expected}"`,
    );
  }
  const { labAgentsManifestPath } = await import("./helpers.mjs");
  const manifestText = fs.readFileSync(labAgentsManifestPath(), "utf8");
  const doc = JSON.parse(manifestText);
  assertManifestBinding(doc, cfg);
  const entries = agentsManifestEntries(doc);
  return {
    human: roster.human,
    agent: chooseTargetAgent(members, entries),
    members,
  };
}

// -- shared visible flows ----------------------------------------------------

/** Pin the Nexus extension row (if unpinned) and activate its spine button to show the real Nexus rail. */
export async function openNexusRail(driver) {
  const alreadyVisible = await driver.page.evaluate(
    `!!document.querySelector('[data-testid="nexus-rail"]')`,
  );
  if (alreadyVisible) return;
  let spineBtn = await driver.rect('button[aria-label="Nexus"]');
  if (!spineBtn) {
    await driver.click('button[aria-label="Extensions"]');
    await sleep(600);
    const pinBox = await driver.page.evaluate(`(() => {
      const rows = [...document.querySelectorAll(".lens-rail-nav-item-row")];
      const row = rows.find(
        (el) => el.querySelector(".lens-rail-item-mid")?.textContent?.trim() === "Nexus",
      );
      const pin = row?.querySelector('button[aria-label="Pin extension"]');
      if (!pin) return null;
      const r = pin.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    })()`);
    if (pinBox) {
      await driver.page.click(pinBox.x, pinBox.y);
      await sleep(400);
    }
    spineBtn = await driver.rect('button[aria-label="Nexus"]');
  }
  if (!spineBtn) throw new Error('Nexus rail spine button (button[aria-label="Nexus"]) not visible');
  await driver.page.click(spineBtn.x, spineBtn.y);
  await driver.waitFor(
    `!!document.querySelector('[data-testid="nexus-rail"]')`,
    8000,
    "nexus extension rail",
  );
}

/** Open the Nexus surface via the visible Extensions rail. */
export async function openNexusSurface(driver) {
  const spine = await driver.page.evaluate(`(() => {
    const el = [...document.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Extensions",
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!spine) throw new Error("Extensions spine icon not visible");
  await driver.page.click(spine.x, spine.y);
  await sleep(800);
  await driver.clickText("button,div,span,a", "Nexus", { contains: false });
  await sleep(1200);
  await driver.waitFor(
    `!!document.querySelector('[data-testid="nexus-dashboard"]')`,
    8000,
    "nexus dashboard",
  );
}

/** Configure the candidate through the VISIBLE manual Gateway affordance.
 * Returns once status shows the candidate URL. */
export async function configureGateway(driver) {
  // First-boot wizard may cover the app on a fresh profile — dismiss via its
  // visible [x]; sign-in happens against the candidate AFTER selection.
  const dismiss = await driver.rect('button[aria-label="Dismiss sign-in"]');
  if (dismiss) {
    await driver.page.click(dismiss.x, dismiss.y);
    await sleep(400);
  }
  const hasBannerInput = await driver.page.evaluate(
    `!!document.querySelector('input[aria-label="Gateway URL"]')`,
  );
  if (!hasBannerInput) {
    // Connected elsewhere (must not happen under lab isolation, but the
    // affordance also lives in the connected-state Gateway settings).
    const summary = await driver.rect('[data-testid="gateway-settings"] summary');
    if (!summary) throw new Error("no visible Gateway affordance");
    await driver.page.click(summary.x, summary.y);
    await sleep(400);
  }
  await driver.click('input[aria-label="Gateway URL"]');
  await driver.type(driver.cfg.gatewayUrl);
  await driver.clickText("button", "Connect");
  await driver.waitFor(
    `(document.querySelector('[data-testid="gateway-settings"] summary')?.textContent ?? "").includes(${JSON.stringify(driver.cfg.gatewayUrl)})`,
    10000,
    "gateway configured to candidate",
  );
  await driver.shot("gateway-configured");
  return true;
}

/** Sign in through the VISIBLE Wizard with the ws-acceptance human. */
export async function signIn(driver, runId) {
  const { name, password } = labHumanCredentials(runId);
  const banner = await driver.rectByText("button", "Sign in");
  if (!banner) throw new Error("sign-in affordance not visible");
  await driver.page.click(banner.x, banner.y);
  await driver.waitFor(`!!document.querySelector('[data-testid="nexus-setup"] input')`, 5000, "wizard");
  await driver.click('[data-testid="nexus-setup"] input');
  // Clear the bus-prefilled name with REAL keyboard select-all, then type —
  // evaluate never mutates focus/selection (Maintainer, dm m_41e67781).
  await driver.page.selectAll();
  await driver.type(name);
  await driver.click('[data-testid="nexus-setup"] input[type=password]');
  await driver.type(password);
  await driver.clickText("button", "Continue");
  await driver.waitFor(
    `!document.querySelector('[data-testid="nexus-signin"]') && !document.querySelector('[data-testid="nexus-setup"]')`,
    15000,
    "sign-in completes (banner + wizard retire)",
  );
  await driver.shot("signed-in");
  return name;
}
// -- per-surface drivers (LP2..LP16) ----------------------------------------
// Each driver: visible controls only; bounded waits on PAINTED state; one
// attribution row recorded per human mutation / agent reply it proves.
// Lab process control rides the sanctioned lab-process hook (never host).
import { execFile } from "node:child_process";

function execLab(cmd, cmdArgs) {
  if (process.env.OCULAR_LAB !== "1") {
    return Promise.reject(new Error(`refusing to run ${cmd} outside the lab`));
  }
  return new Promise((resolvePromise, reject) => {
    execFile(cmd, cmdArgs, { timeout: 180_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${cmdArgs.join(" ")}: ${String(stderr || err.message).slice(0, 300)}`));
      else resolvePromise(String(stdout));
    });
  });
}

const marker = (tag) => `${tag}_${Date.now()}`;

/** Open the Nexus chooser through the visible Context Explorer pane picker. */
async function openContextPane(driver) {
  const already = await driver.rect('[data-testid="nexus-chat-chooser"]');
  if (already) return;

  let picker = await driver.rect("button.lens-new-pane-card");
  if (!picker) {
    let addPane = await driver.rect('button[aria-label="New pane"]');
    if (!addPane) {
      await driver.click('button[title="Open Context Explorer"]');
      await driver.waitFor(
        `!!document.querySelector('button[aria-label="New pane"]')`,
        8000,
        "Context Explorer New pane control",
      );
      addPane = await driver.rect('button[aria-label="New pane"]');
    }
    await driver.page.click(addPane.x, addPane.y);
    await driver.waitFor(
      `!!document.querySelector("button.lens-new-pane-card")`,
      8000,
      "New pane picker",
    );
    picker = await driver.rect("button.lens-new-pane-card");
  }

  const nexusCard = await driver.page.evaluate(`(() => {
    const el = [...document.querySelectorAll("button.lens-new-pane-card")]
      .find((button) =>
        button.querySelector(".lens-new-pane-card-label")?.textContent.trim() === "Nexus"
        && button.getBoundingClientRect().width > 0
      );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!nexusCard) throw new Error("Nexus card not visible in New pane picker");
  await driver.page.click(nexusCard.x, nexusCard.y);
  await driver.waitFor(
    `!!document.querySelector('[data-testid="nexus-chat-chooser"]')`,
    8000,
    "nexus context pane",
  );
}

async function openAgentSession(driver, agentName) {
  await openContextPane(driver);
  await driver.click(`button[aria-label="Open agent ${agentName}"]`);
  await driver.waitFor(
    `!!document.querySelector("textarea")`,
    8000,
    `session composer for ${agentName}`,
  );
}

/** Type into the visible composer textarea and click the send affordance.
 * The submit control is an ICON-ONLY IconButton (ArrowUp) whose accessible
 * name is aria-label="Send" — its textContent is empty, so text-based
 * clicking can never find it. */
async function composerSend(driver, text) {
  await driver.click("textarea");
  await driver.type(text);
  await driver.click('button[aria-label="Send"]');
}

/** Queue a send during an ACTIVE turn. The visible composer action forks to
 * Steer while in flight; the queue affordance is the Ctrl/Cmd+Shift+Enter
 * keystroke — a human keyboard path, not a click on the steer control. */
async function composerQueue(driver, text) {
  await driver.click("textarea");
  await driver.type(text);
  await driver.page.pressEnter({ ctrl: true, shift: true });
}

/** Durable attribution (Maintainer m_ee44da61 gap 2, revised m_9e074404): thread/DM
 * rows are consumed from the plugin's OWN history refresh (rest-provenance
 * rows — never an anonymous driver fetch) by unique marker, and the REAL
 * sender stable id is asserted + stored — never synthesized from the
 * intended actor. Paths use the raw name exactly as the plugin records. */
async function durableRow(cfg, lane, target, markerText, identities, expect, index0) {
  if (!Number.isInteger(index0) || index0 < 0) {
    throw new Error(
      "durableRow requires the per-op snapshot index captured BEFORE the visible send",
    );
  }
  const apiPath = lane === "thread"
    ? `/api/v1/threads/${target}/history`
    : `/api/v1/dms/${target}/history`;
  const provRow = await waitForRestProvenance({
    path: apiPath,
    index0,
    runId: cfg.runId,
    readinessSha256: cfg.readinessSha256,
    timeoutMs: 30000,
    accept: (r) => {
      const rowEntries = r.payload?.entries ?? r.payload;
      return Array.isArray(rowEntries) &&
        rowEntries.some((e) => (e.body ?? "").includes(markerText));
    },
  });
  const payload = provRow.payload;
  const entries = payload.entries ?? payload;
  const row = [...entries].reverse().find((e) => (e.body ?? "").includes(markerText));
  if (!row) throw new Error(`durable ${lane} row for marker not found in gateway history`);
  const sender = resolveDurableSender(row, identities);
  const senderId = stableMemberId(sender);
  const expectedId = stableMemberId(expect === "human" ? identities.human : identities.agent);
  if (senderId !== expectedId) {
    throw new Error(
      `durable ${lane} row sender ${row.from} (${senderId}) is not the expected ${expect} (${expectedId})`,
    );
  }
  return senderId;
}

/** LP3 canonical durable attribution (Maintainer m_f1d3508d): the bus appends
 * EXACTLY ONE action=thread.create developer-event row per thread, carrying
 * from=<caller name> + session_id; a human caller has NO agent id (an agent
 * caller carries both). Entries come from the gateway history evidence read. */
export function threadCreateAttribution(entries, identities) {
  const rows = (entries ?? []).filter((e) => {
    if ((e.action ?? "") === "thread.create") return true;
    try { return JSON.parse(e.body ?? "").action === "thread.create"; }
    catch { return false; }
  });
  if (rows.length === 0) throw new Error("canonical thread.create row not found in gateway history");
  if (rows.length !== 1) {
    throw new Error(`exactly one thread.create row required, found ${rows.length}`);
  }
  const row = rows[0];
  const from = row.from ?? row.fromName ?? row.from_name;
  const sessionId = row.sessionId ?? row.session_id;
  const rowAgentId = row.agentId ?? row.agent_id ?? row.agentName ?? row.agent_name;
  if (from !== identities.human.name) {
    throw new Error(`thread.create row from "${from}" is not the signed-in human`);
  }
  if (rowAgentId) {
    throw new Error(`thread.create row carries agent id "${rowAgentId}" — not a human caller`);
  }
  if (sessionId !== identities.human.sessionId) {
    throw new Error(
      `thread.create row session "${sessionId}" does not match the human session "${identities.human.sessionId}"`,
    );
  }
  return sessionId;
}

/** LP8-LP12 canonical caller identity (Maintainer m_f1d3508d / m_647f2264): the
 * agent-session WebSocket is OWNED by the Python ObserveReader — renderer
 * CDP is structurally blind to it, so the ONLY honest source is the
 * backend's evidence JSONL. The persisted caller comes from a NEW
 * direction=recv, state=completed command.receipt provenance row in the
 * op's delta, correlated by exact clientMessageId (when the op has one),
 * commandKind, and commanded session. Missing / running-only / mismatched
 * rows all fail — the intended human is never assumed. */
export function receiptAttribution(rows, opts) {
  const { clientMessageId = null, kinds, sessionId, identities } = opts;
  const receipts = (rows ?? []).filter((r) => {
    if (!r || r.direction !== "recv") return false;
    if (r.t !== "command.receipt" || r.state !== "completed") return false;
    if (!kinds.includes(r.commandKind)) return false;
    if (r.sessionId !== sessionId) return false;
    if (clientMessageId !== null && r.clientId !== clientMessageId) return false;
    return true;
  });
  if (receipts.length === 0) {
    throw new Error(
      `no NEW completed command.receipt row for ${kinds.join("/")} on ${sessionId}` +
      (clientMessageId ? ` (clientMessageId ${clientMessageId})` : ""),
    );
  }
  const r = receipts[receipts.length - 1];
  if (
    r.callerKind !== "human" ||
    r.callerName !== identities.human.name ||
    r.callerAgentId ||
    r.callerSessionId !== identities.human.sessionId
  ) {
    throw new Error(
      `command.receipt caller ${r.callerName}/${r.callerSessionId}` +
      `${r.callerAgentId ? `/${r.callerAgentId}` : ""} (${r.callerKind}) ` +
      "is not the signed-in human",
    );
  }
  return r.callerId ?? r.callerSessionId;
}

/** The exact clientMessageId of OUR op: the ObserveReader records every
 * outbound input/steer/interrupt envelope at its send boundary with
 * direction=sent. Within one op's delta there must be EXACTLY ONE. */
export function sentClientMessageId(rows, { type }) {
  const sent = (rows ?? []).filter(
    (r) =>
      r && r.direction === "sent" && r.t === type &&
      typeof r.clientMessageId === "string" && r.clientMessageId.length > 0,
  );
  if (sent.length !== 1) {
    throw new Error(
      `expected exactly one sent ${type} envelope in the delta, found ${sent.length}`,
    );
  }
  return sent[0].clientMessageId;
}

/** The exact clientCommandId of OUR command op (e.g. the visible Compact):
 * the send boundary records t=command envelopes with clientCommandId and
 * name. Exactly one per delta — an unrelated command can never bind. */
export function sentCommandId(rows, { name }) {
  const sent = (rows ?? []).filter(
    (r) =>
      r && r.direction === "sent" && r.t === "command" && r.name === name &&
      typeof r.clientCommandId === "string" && r.clientCommandId.length > 0,
  );
  if (sent.length !== 1) {
    throw new Error(
      `expected exactly one sent ${name} command envelope in the delta, found ${sent.length}`,
    );
  }
  return sent[0].clientCommandId;
}

/** Bounded wait for the canonical receipt (the durable projection races the
 * paint) — re-reads the provenance delta, never the app. */
async function awaitReceiptAttribution(session, prov0, opts, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return receiptAttribution(readProvenance(session).slice(prov0.length), opts);
    } catch (err) {
      if (Date.now() > end) throw err;
      await sleep(500);
    }
  }
}

export function humanRow(identities, surface, callerId) {
  // NO fallback synthesis (Reviewer m_555cc1d2 #1): the caller id must come from
  // a canonical persisted correlate (history row, audit event, or receipt).
  if (typeof callerId !== "string" || callerId.length === 0) {
    throw new Error(`${surface}: attribution requires a durable caller id`);
  }
  return {
    surface, origin: "human",
    callerId,
    targetAgentId: stableMemberId(identities.agent),
  };
}
export function agentRow(identities, surface, authorId) {
  if (typeof authorId !== "string" || authorId.length === 0) {
    throw new Error(`${surface}: attribution requires a durable author id`);
  }
  return {
    surface, origin: "agent",
    authorId,
    targetHumanId: stableMemberId(identities.human),
  };
}

/** Wait for the SECOND painted occurrence of `text` (the reply, not our own
 * input) while sampling paint growth — proves a progressive stream. */
async function waitEchoWithGrowth(driver, text, ms) {
  const samples = [];
  const end = Date.now() + ms;
  for (;;) {
    samples.push(await driver.page.evaluate(`document.body.textContent.length`));
    if (await driver.page.evaluate(
      `document.body.textContent.split(${JSON.stringify(text)}).length >= 3`,
    )) break;
    if (Date.now() > end) throw new Error(`timeout: streamed echo of ${text}`);
    await sleep(700);
  }
  assertProgressiveGrowth(samples);
  return samples;
}

export const SURFACE_DRIVERS = Object.freeze({
  async LP2(driver) {
    // Hydration: the dashboard tiles paint live counts from the candidate
    // store and opening Channels paints a real transcript lane.
    await driver.waitFor(
      `[...document.querySelectorAll(".nx-card-sub")].some((e) => /\d/.test(e.textContent))`,
      10000,
      "dashboard tiles hydrate with counts",
    );
    await driver.shot("lp2-hydrated");
    return { screenshot: "lp2-hydrated.jpg" };
  },

  async LP3(driver, { identities }) {
    // Create a thread through the visible new-channel affordance, with the
    // target agent as member so the lane binds human<->agent.
    // Per-op snapshot BEFORE the visible create action: the LP3 waits accept
    // ONLY rows the product appends after this point — a preserved same-run
    // retry can never consume older authenticated rows.
    const index0 = restProvenanceRows().length;
    const name = `lp3-${Date.now().toString(36)}`;
    await openNexusRail(driver);
    await openContextPane(driver);
    // The rail's add control: "+" with aria-label="New channel". The modal's
    // name input is the labeled #nx-new-channel-name field (its placeholder
    // is "e.g. backend" — never selectable by a placeholder guess).
    await driver.click('button[aria-label="New channel"]');
    await driver.waitFor(
      `!!document.querySelector("#nx-new-channel-name")`,
      6000,
      "new channel modal input",
    );
    await driver.click("#nx-new-channel-name");
    await driver.type(name);
    const memberBox = await driver.rectByText("button,label,span", identities.agent.name, { contains: true });
    if (!memberBox) {
      throw new Error(`target member "${identities.agent.name}" not selectable in the new-channel modal`);
    }
    await driver.page.click(memberBox.x, memberBox.y);
    await driver.clickText("button", "Create", { contains: true });
    await driver.waitForText(name, 10000, "created thread visible");
    // Durable evidence (m_9e074404): the plugin's OWN threads refresh lists
    // the thread with the target agent — consumed, never fetched.
    const threadsRow = await waitForRestProvenance({
      path: "/api/v1/threads",
      index0,
      runId: driver.cfg.runId,
      readinessSha256: driver.cfg.readinessSha256,
      timeoutMs: 30000,
      accept: (r) => {
        const list = r.payload?.threads ?? r.payload;
        return Array.isArray(list) && list.some((t) => t.name === name);
      },
    });
    const threads = threadsRow.payload;
    const row = (threads.threads ?? threads).find((t) => t.name === name);
    if (!row) throw new Error("created thread absent from gateway thread list");
    if (!(row.members ?? []).includes(identities.agent.name)) {
      throw new Error("created thread does not durably include the target agent");
    }
    await driver.shot("lp3-thread-created");
    driver.lp3Thread = name;
    // Canonical durable attribution: EXACTLY ONE action=thread.create row
    // carrying from=human + session_id (human caller has no agent id).
    const historyRow = await waitForRestProvenance({
      path: `/api/v1/threads/${name}/history`,
      index0,
      runId: driver.cfg.runId,
      readinessSha256: driver.cfg.readinessSha256,
      timeoutMs: 30000,
      accept: (r) => {
        const rowEntries = r.payload?.entries ?? r.payload;
        return Array.isArray(rowEntries) && rowEntries.some((e) => {
          if ((e.action ?? "") === "thread.create") return true;
          try { return JSON.parse(e.body ?? "").action === "thread.create"; }
          catch { return false; }
        });
      },
    });
    const history = historyRow.payload;
    const creatorSession = threadCreateAttribution(history.entries ?? history, identities);
    driver.recordAttribution(humanRow(identities, "thread-create", creatorSession));
    return { thread: name };
  },

  async LP4(driver, { identities }) {
    const thread = driver.lp3Thread;
    if (!thread) throw new Error("LP4 requires the LP3 thread");
    await openContextPane(driver);
    await driver.clickText("button", `# ${thread}`, { contains: true }).catch(async () => {
      await driver.clickText("button,div,span", thread, { contains: true });
    });
    const text = marker("LP4_POST");
    await driver.waitFor(`!!document.querySelector("textarea")`, 8000, "thread composer");
    const index0 = restProvenanceRows().length; // snapshot BEFORE the visible send
    await composerSend(driver, text);
    await driver.waitForText(text, 15000, "thread post painted");
    await driver.shot("lp4-thread-post");
    driver.lp4Marker = text;
    const senderId = await durableRow(driver.cfg, "thread", thread, text, identities, "human", index0);
    driver.recordAttribution(humanRow(identities, "thread-post", senderId));
    return { marker: text };
  },

  async LP5(driver, { identities }) {
    // Reply in-thread via the visible per-row reply affordance.
    if (!driver.lp4Marker) throw new Error("LP5 requires the LP4 post");
    const row = await driver.rectByText("div,span,p", driver.lp4Marker, { contains: true });
    if (!row) throw new Error("LP4 row not visible for reply");
    // The actions bar is display:none until .nxw-row:hover — a REAL pointer
    // hover reveals it; the Reply control paints "↩" and is only reachable
    // by its accessible name.
    await driver.page.hover(row.x, row.y);
    await driver.waitFor(
      `(() => {
        const b = document.querySelector('button[aria-label="Reply to message"]');
        return !!b && b.getBoundingClientRect().width > 0;
      })()`,
      6000,
      "hover reveals the Reply to message control",
    );
    await driver.click('button[aria-label="Reply to message"]');
    const text = marker("LP5_REPLY");
    const index0 = restProvenanceRows().length; // snapshot BEFORE the visible send
    await composerSend(driver, text);
    await driver.waitForText(text, 15000, "thread reply painted");
    await driver.shot("lp5-thread-reply");
    const senderId = await durableRow(driver.cfg, "thread", driver.lp3Thread, text, identities, "human", index0);
    driver.recordAttribution(humanRow(identities, "thread-reply", senderId));
    return { marker: text };
  },

  async LP6(driver, { identities }) {
    // The TARGET AGENT replies in-thread: ask it, by thread post, to echo.
    const text = marker("LP6_AGENT");
    const index0 = restProvenanceRows().length; // snapshot BEFORE the visible send
    await composerSend(driver, `${identities.agent.name}: reply in this thread with exactly ${text}`);
    // The echo must arrive as a SECOND occurrence, from the agent.
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(text)}).length >= 3`,
      120000,
      "agent in-thread reply painted",
    );
    await driver.shot("lp6-agent-thread-reply");
    const authorId = await durableRow(driver.cfg, "thread", driver.lp3Thread, text, identities, "agent", index0);
    driver.recordAttribution(agentRow(identities, "thread-agent-reply", authorId));
    return { marker: text };
  },

  async LP7(driver, { identities }) {
    // Two-way DM through the VISIBLE per-row DM entry.
    await openContextPane(driver);
    await driver.click(`button[aria-label="DM ${identities.agent.name}"]`);
    await driver.waitFor(
      `!!document.querySelector("textarea")`,
      8000,
      "dm composer",
    );
    const text = marker("LP7_DM");
    const index0 = restProvenanceRows().length; // snapshot BEFORE the visible send
    await composerSend(driver, `Reply to this DM with exactly ${text}`);
    await driver.waitForText(text, 15000, "dm send painted");
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(text)}).length >= 3`,
      120000,
      "agent dm reply painted",
    );
    await driver.shot("lp7-dm-two-way");
    const callerId = await durableRow(driver.cfg, "dm", identities.agent.name, `Reply to this DM with exactly ${text}`, identities, "human", index0);
    const authorId = await durableRow(driver.cfg, "dm", identities.agent.name, text, identities, "agent", index0);
    driver.recordAttribution(humanRow(identities, "dm-two-way", callerId));
    driver.recordAttribution(agentRow(identities, "dm-two-way", authorId));
    return { marker: text };
  },

  async LP8(driver, { identities }) {
    await openAgentSession(driver, identities.agent.name);
    const provenanceBefore = readProvenance(identities.agent.name);
    const text = marker("LP8_SESSION");
    await composerSend(driver, `Reply with exactly ${text} and nothing else.`);
    await driver.waitForText(text, 15000, "session input receipt painted");
    await waitEchoWithGrowth(driver, text, 180000);
    await driver.shot("lp8-session-stream");
    driver.lp8Marker = text;
    // Canonical persisted correlate (Reviewer m_555cc1d2): new run-bound observe
    // frames INCLUDING our lens:nexus input receipt must exist backend-side.
    const delta = provenanceDelta(provenanceBefore, readProvenance(identities.agent.name), driver.cfg);
    if (delta.inputReceipts < 1) {
      throw new Error("no persisted lens:nexus input receipt for the session prompt");
    }
    // Caller identity from the durable receipt itself (Maintainer m_f1d3508d):
    // the recorded send boundary yields the exact clientMessageId; the NEW
    // completed harness.prompt receipt row must name the human caller.
    const cid = sentClientMessageId(
      readProvenance(identities.agent.name).slice(provenanceBefore.length),
      { type: "input" },
    );
    const callerId = await awaitReceiptAttribution(identities.agent.name, provenanceBefore, {
      clientMessageId: cid, kinds: ["harness.prompt"],
      sessionId: identities.agent.sessionId, identities,
    });
    driver.recordAttribution(humanRow(identities, "session-prompt-stream", callerId));
    return { marker: text, frames: delta.added };
  },

  async LP9(driver, { identities }) {
    // Queued send: a second send during an active turn shows the visible
    // queue state, then drains exactly once.
    const long = marker("LP9_LONG");
    await composerSend(driver, `Count slowly to five, then reply ${long}.`);
    // The first envelope must be recorded (its paint proves the round-trip)
    // BEFORE the snapshot, so the delta holds exactly the QUEUED envelope.
    await driver.waitForText(long, 15000, "first send painted before queueing");
    const provenanceBefore = readProvenance(identities.agent.name);
    const queued = marker("LP9_QUEUED");
    await composerQueue(driver, `After that, reply exactly ${queued}.`);
    await driver.waitFor(
      `!!document.querySelector('[data-testid="durable-command-queue"]')`,
      20000,
      "visible queue state",
    );
    await driver.shot("lp9-queued");
    await driver.waitFor(
      `!document.querySelector('[data-testid="durable-command-queue"]')`,
      240000,
      "queue state removed after drain",
    );
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(queued)}).length >= 3`,
      240000,
      "queued send drained and answered",
    );
    assertQueueLifecycle({ appeared: true, removed: true, completed: true });
    const delta = provenanceDelta(provenanceBefore, readProvenance(identities.agent.name), driver.cfg);
    if (delta.inputReceipts < 1) throw new Error("no persisted receipt for the queued send");
    const cid = sentClientMessageId(
      readProvenance(identities.agent.name).slice(provenanceBefore.length),
      { type: "input" },
    );
    const callerId = await awaitReceiptAttribution(identities.agent.name, provenanceBefore, {
      clientMessageId: cid, kinds: ["harness.prompt"],
      sessionId: identities.agent.sessionId, identities,
    });
    driver.recordAttribution(humanRow(identities, "queued-send", callerId));
    return { markers: [long, queued], frames: delta.added };
  },

  async LP10(driver, { identities }) {
    // Mid-stream steer via the visible Steer control.
    const base = marker("LP10_BASE");
    await composerSend(driver, `Count slowly to ten, then reply ${base}.`);
    const steer = marker("LP10_STEER");
    // The steer control is the icon-only composer action whose accessible
    // name forks while a turn is in flight. The name follows the agent's
    // reported steerCapability: native_steer paints "Steer message",
    // interrupt_and_send (what harness/claude and harness/codex report)
    // paints "Interrupt & send message" — same visible control either way.
    const STEER = 'button[aria-label="Steer message"], button[aria-label="Interrupt & send message"]';
    await driver.waitFor(
      `!!document.querySelector(${JSON.stringify(STEER)})`,
      30000,
      "active-turn Steer control appears",
    );
    await driver.click("textarea");
    await driver.type(`Also mention exactly ${steer}.`);
    const provenanceBefore = readProvenance(identities.agent.name);
    await driver.click(STEER);
    // Outcome, not our own input row: the steer marker must paint a SECOND
    // time (the agent honored it) — first occurrence is merely our text.
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(steer)}).length >= 3`,
      120000,
      "steer OUTCOME painted (agent mentions the steer marker)",
    );
    await driver.shot("lp10-steer");
    const delta = provenanceDelta(provenanceBefore, readProvenance(identities.agent.name), driver.cfg);
    if (delta.added < 1) throw new Error("no persisted frames for the accepted steer");
    const cid = sentClientMessageId(
      readProvenance(identities.agent.name).slice(provenanceBefore.length),
      { type: "steer" },
    );
    const callerId = await awaitReceiptAttribution(identities.agent.name, provenanceBefore, {
      clientMessageId: cid, kinds: ["harness.steer"],
      sessionId: identities.agent.sessionId, identities,
    });
    driver.recordAttribution(humanRow(identities, "steer", callerId));
    return { markers: [base, steer], frames: delta.added };
  },

  async LP11(driver, { identities }) {
    // Interrupt/cancel via the visible Stop control; clean settle.
    await composerSend(driver, "Count slowly to one hundred.");
    // With an empty draft the in-flight composer action is the icon-only
    // Stop (aria-label="Stop"); the auxiliary bar may also paint a text
    // "Stop" — retirement must clear BOTH.
    await driver.waitFor(
      `!!document.querySelector('button[aria-label="Stop"]')`,
      30000,
      "active-turn Stop control appears",
    );
    const provenanceBefore = readProvenance(identities.agent.name);
    await driver.click('button[aria-label="Stop"]');
    // Terminal settle: every Stop affordance retires AND the aria-labelled
    // Send returns — and the hundred-count must NOT have completed (the
    // turn really was cut).
    await driver.waitFor(
      `!document.querySelector('button[aria-label="Stop"]')
        && ![...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Stop")
        && !!document.querySelector('button[aria-label="Send"]')`,
      60000,
      "terminal settle: Stop retired, Send available",
    );
    const completed = await driver.page.evaluate(
      `document.body.textContent.includes("one hundred")`,
    );
    if (completed) throw new Error("interrupt did not cut the turn — count completed");
    const delta = provenanceDelta(provenanceBefore, readProvenance(identities.agent.name), driver.cfg);
    if (delta.added < 1) throw new Error("no persisted frames across the interrupted turn");
    await driver.shot("lp11-interrupt");
    const cid = sentClientMessageId(
      readProvenance(identities.agent.name).slice(provenanceBefore.length),
      { type: "interrupt" },
    );
    const callerId = await awaitReceiptAttribution(identities.agent.name, provenanceBefore, {
      clientMessageId: cid, kinds: ["harness.interrupt"],
      sessionId: identities.agent.sessionId, identities,
    });
    driver.recordAttribution(humanRow(identities, "interrupt-cancel", callerId));
    return { frames: delta.added };
  },

  async LP12(driver, { identities }) {
    // Compact via the visible brief action; transcript stays coherent.
    const provenanceBefore = readProvenance(identities.agent.name);
    await driver.clickText("button", "Compact", { contains: true });
    await driver.waitFor(
      `!document.querySelector('[role="alert"]')`,
      30000,
      "compact settles without error banner",
    );
    // Completion/revision signal: backend frames flowed for the compact AND
    // the transcript stays coherent (the exact LP8 marker still paints).
    const end = Date.now() + 120_000;
    let delta = null;
    for (;;) {
      try {
        delta = provenanceDelta(provenanceBefore, readProvenance(identities.agent.name), driver.cfg);
        break;
      } catch {
        if (Date.now() > end) throw new Error("no persisted compact completion/revision frames");
        await sleep(1000);
      }
    }
    if (driver.lp8Marker) {
      await driver.waitForText(driver.lp8Marker, 30000, "transcript coherent after compact");
    }
    await driver.shot("lp12-compact");
    // Bind to OUR visible Compact: exactly one sent compact command envelope
    // in the delta yields the exact clientCommandId the completed receipt's
    // clientId must equal — an unrelated fresh compact receipt can never
    // satisfy this (Reviewer via Maintainer m_8d4c1813).
    const cid = sentCommandId(
      readProvenance(identities.agent.name).slice(provenanceBefore.length),
      { name: "compact" },
    );
    const callerId = await awaitReceiptAttribution(identities.agent.name, provenanceBefore, {
      clientMessageId: cid, kinds: ["harness.compact"],
      sessionId: identities.agent.sessionId, identities,
    });
    driver.recordAttribution(humanRow(identities, "compact", callerId));
    return { frames: delta.added };
  },

  async LP13(driver, { identities }) {
    // Renderer reload rehydrates without loss: the LP8 marker must repaint.
    const anchor = driver.lp8Marker;
    if (!anchor) throw new Error("LP13 requires the exact LP8 marker");
    await driver.page.reload();
    await new Promise((r) => setTimeout(r, 4000));
    await openAgentSession(driver, identities.agent.name);
    await driver.waitForText(anchor, 30000, "exact LP8 marker repaints after reload");
    await driver.shot("lp13-reload");
    return { anchored: anchor };
  },

  async LP14(driver) {
    // Gateway restart: the typed down-state must be OBSERVED, not assumed —
    // watch concurrently with the restart so a fast bounce cannot slip the
    // window; require the SPECIFIC typed state, then its retirement plus a
    // healthy gateway (Maintainer m_ee44da61 gap 4).
    const DOWN = `!!document.querySelector('[data-testid="queue-authority-banner"]')
      || document.body.textContent.includes("gateway unreachable")
      || document.body.textContent.includes("not connected")`;
    let sawDown = false;
    const watcher = (async () => {
      const end = Date.now() + 90_000;
      while (Date.now() < end && !sawDown) {
        try {
          if (await driver.page.evaluate(DOWN)) { sawDown = true; return; }
        } catch { /* renderer busy mid-restart — keep watching */ }
        await sleep(200);
      }
    })();
    await execLab("lab-process", ["restart", "gateway"]);
    await watcher;
    if (!sawDown) throw new Error("typed gateway down-state never painted during restart");
    await driver.shot("lp14-degraded");
    const end = Date.now() + 120_000;
    for (;;) {
      try {
        await gatewayGet(driver.cfg, "/api/v1/health");
        break;
      } catch {
        if (Date.now() > end) throw new Error("gateway never became healthy after restart");
        await sleep(1000);
      }
    }
    await driver.waitFor(`!(${DOWN})`, 120_000, "typed down-state retires after recovery");
    await driver.shot("lp14-recovered");
    return {};
  },

  async LP15(driver, { identities }) {
    // Daemon restart: rehydration + WS resume without reload.
    await execLab("lab-process", ["restart", "daemon"]);
    const text = marker("LP15_AFTER");
    await driver.waitFor(
      `!!document.querySelector("textarea")`,
      120000,
      "composer usable after daemon restart",
    );
    await composerSend(driver, `Reply with exactly ${text}.`);
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(text)}).length >= 3`,
      180000,
      "post-daemon-restart send answered (WS resumed)",
    );
    await driver.shot("lp15-daemon-restart");
    return { marker: text };
  },

  async LP16(driver) {
    // Typed failures render and recover: stop the gateway, drive a visible
    // send, require the typed refusal + retained draft, restore, resend.
    await execLab("lab-process", ["stop", "gateway"]);
    const text = marker("LP16_TYPED");
    await driver.click("textarea");
    await driver.type(`Reply with exactly ${text}.`);
    await driver.click('button[aria-label="Send"]');
    await driver.waitFor(
      `!!document.querySelector('[role="alert"], .nx-banner') || document.body.textContent.includes("Failed")`,
      30000,
      "typed failure surfaces while gateway is down",
    );
    const draftKept = await driver.page.evaluate(
      `document.querySelector("textarea")?.value ?? ""`,
    );
    if (!draftKept.includes(text)) throw new Error("draft lost on typed failure");
    await driver.shot("lp16-typed-failure");
    await execLab("lab-process", ["start", "gateway"]);
    // Real send-ready recovery: gateway health answers AND the painted state
    // shows neither a typed failure banner nor a sign-in demand.
    const recoveryEnd = Date.now() + 120_000;
    for (;;) {
      try {
        await gatewayGet(driver.cfg, "/api/v1/health");
        break;
      } catch {
        if (Date.now() > recoveryEnd) throw new Error("gateway never came back for LP16 recovery");
        await sleep(1000);
      }
    }
    await driver.waitFor(
      `!document.querySelector('[data-testid="nexus-signin"]') && !document.querySelector('[role="alert"]')`,
      60_000,
      "painted send-ready state after gateway returns",
    );
    await driver.click('button[aria-label="Send"]');
    await driver.waitFor(
      `document.body.textContent.split(${JSON.stringify(text)}).length >= 3`,
      180000,
      "recovered send answered",
    );
    await driver.shot("lp16-recovered");
    return { marker: text };
  },
});
