// Durable LIVE check for the first manifest-fed plugin proof.
//
// Drives the running Electron renderer over CDP (port 9222). It does not
// launch Electron and must not call browser.close(); closing the CDP browser
// object closes the Electron window.
//
// Default target is the nexus proof plugin:
//   node scripts/lens-verify-plugin-mechanics.mjs
//
// Config:
//   --config=internal/plugin-acceptance/nexus.json
//   --cdp-url=http://127.0.0.1:9224
//   --plugin-id=lens.nexus
//   --surface-id=nexus
//   --label=Nexus
//   --namespace=nexus
//   --status-verb=status
//   --manifest-source=manifest
//   --expected-surface=nexus
//   --expected-verb=status
//   --expected-registered-plugin=lens.nexus
//
// Env mirrors:
//   LENS_PLUGIN_ACCEPTANCE_CONFIG=internal/plugin-acceptance/nexus.json
//   LENS_PLUGIN_ID=lens.nexus
//   LENS_PLUGIN_SURFACE_ID=nexus
//   LENS_PLUGIN_LABEL=Nexus
//   LENS_PLUGIN_NAMESPACE=nexus
//   LENS_PLUGIN_STATUS_VERB=status
//   LENS_PLUGIN_MANIFEST_SOURCE=manifest
//   LENS_PLUGIN_EXPECTED_SURFACES=nexus,nexus-pane
//   LENS_PLUGIN_EXPECTED_VERBS=status,threads
//   LENS_PLUGIN_EXPECTED_REGISTERED_PLUGINS=lens.nexus
//   LENS_PLUGIN_CDP_URL=http://127.0.0.1:9222

import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "playwright";

const DEFAULTS = Object.freeze({
  cdpUrl: "http://127.0.0.1:9222",
  pluginId: "lens.nexus",
  surfaceId: "nexus",
  label: "Nexus",
  statusVerb: "status",
  expectedManifestSource: "manifest",
});

const STEP_TIMEOUT = 10_000;
const SETTLE_MS = 350;

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function splitList(value) {
  return asArray(value)
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniq(items) {
  return [...new Set(items.filter(Boolean))];
}

function kebabToCamel(value) {
  return value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function parseArgs(args = []) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--") || arg === "--self-test") continue;
    const [rawKey, inlineValue] = arg.slice(2).split(/=(.*)/s, 2);
    const key = kebabToCamel(rawKey);
    const value =
      inlineValue !== undefined
        ? inlineValue
        : args[index + 1] && !args[index + 1].startsWith("--")
          ? args[++index]
          : "true";
    if (parsed[key] === undefined) {
      parsed[key] = value;
    } else {
      parsed[key] = [...asArray(parsed[key]), value];
    }
  }
  return parsed;
}

function readJsonConfig(filePath) {
  if (!filePath) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function configFromInputs(env = process.env, args = process.argv.slice(2), suppliedConfig = {}) {
  const cli = parseArgs(args);
  const fileConfig = readJsonConfig(cli.config || env.LENS_PLUGIN_ACCEPTANCE_CONFIG);
  const config = { ...fileConfig, ...suppliedConfig };
  const pluginId = cli.pluginId || env.LENS_PLUGIN_ID || config.pluginId || DEFAULTS.pluginId;
  const namespace =
    cli.namespace ||
    env.LENS_PLUGIN_NAMESPACE ||
    config.namespace ||
    pluginId.split(".").pop();
  const statusVerb =
    cli.statusVerb ||
    env.LENS_PLUGIN_STATUS_VERB ||
    config.statusVerb ||
    DEFAULTS.statusVerb;
  const surfaceId =
    cli.surfaceId ||
    env.LENS_PLUGIN_SURFACE_ID ||
    config.surfaceId ||
    DEFAULTS.surfaceId;
  const expectedSurfaces = uniq([
    ...splitList(config.expectedSurfaces),
    ...splitList(env.LENS_PLUGIN_EXPECTED_SURFACES),
    ...splitList(cli.expectedSurface),
  ]);
  const expectedVerbs = uniq([
    ...splitList(config.expectedVerbs),
    ...splitList(env.LENS_PLUGIN_EXPECTED_VERBS),
    ...splitList(cli.expectedVerb),
  ]);
  const expectedRegisteredPlugins = uniq([
    ...splitList(config.expectedRegisteredPlugins),
    ...splitList(env.LENS_PLUGIN_EXPECTED_REGISTERED_PLUGINS),
    ...splitList(cli.expectedRegisteredPlugin),
  ]);
  return {
    cdpUrl: cli.cdpUrl || env.LENS_PLUGIN_CDP_URL || config.cdpUrl || DEFAULTS.cdpUrl,
    pluginId,
    namespace,
    surfaceId,
    label: cli.label || env.LENS_PLUGIN_LABEL || config.label || DEFAULTS.label,
    statusVerb,
    expectedManifestSource:
      cli.manifestSource ||
      env.LENS_PLUGIN_MANIFEST_SOURCE ||
      config.expectedManifestSource ||
      config.manifestSource ||
      DEFAULTS.expectedManifestSource,
    expectedSurfaces: expectedSurfaces.length > 0 ? expectedSurfaces : [surfaceId],
    expectedVerbs: expectedVerbs.length > 0 ? expectedVerbs : [statusVerb],
    expectedRegisteredPlugins:
      expectedRegisteredPlugins.length > 0 ? expectedRegisteredPlugins : [pluginId],
    statusWire: `${namespace}.${statusVerb}`,
    expectedWires: (expectedVerbs.length > 0 ? expectedVerbs : [statusVerb]).map(
      (verb) => `${namespace}.${verb}`,
    ),
  };
}

function configFromEnv(env = process.env) {
  return configFromInputs(env, []);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function surfaceMatches(surface, cfg) {
  const haystack = [
    surface.id,
    surface.title,
    surface.text,
    surface.pluginId,
    surface.extensionId,
    surface.extensionSurfaceId,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return (
    surface.kind === "extension" &&
    (haystack.includes(cfg.pluginId.toLowerCase()) ||
      haystack.includes(cfg.surfaceId.toLowerCase()) ||
      haystack.includes(cfg.label.toLowerCase()) ||
      cfg.expectedSurfaces.some((surfaceId) =>
        haystack.includes(surfaceId.toLowerCase()),
      ))
  );
}

function selectTargetSurface(surfaces, cfg) {
  const matches = surfaces.filter((surface) => surfaceMatches(surface, cfg));
  return matches.find(isSurfaceVisiblyMounted) ?? matches[0] ?? null;
}

function isSurfaceVisiblyMounted(surface) {
  return Boolean(
    surface &&
      surface.kind === "extension" &&
      surface.textLength > 20 &&
      surface.errorBoundaryCount === 0,
  );
}

function sameSet(actual, expected) {
  return (
    actual.length === expected.length &&
    expected.every((item) => actual.includes(item))
  );
}

function markerArrays(marker) {
  return {
    registered: Array.isArray(marker?.registered) ? marker.registered : [],
    failed: Array.isArray(marker?.failed) ? marker.failed : [],
  };
}

function manifestSourceIsProven(source, cfg = configFromEnv({})) {
  const marker = markerArrays(source?.marker);
  const markerMatches =
    marker.registered.length > 0 &&
    sameSet(marker.registered, cfg.expectedRegisteredPlugins) &&
    marker.failed.length === 0;
  return (
    markerMatches ||
    source?.source === cfg.expectedManifestSource ||
    source?.domSource === cfg.expectedManifestSource
  );
}

function activePluginIdsHaveExpected(activePluginIds, cfg) {
  return cfg.expectedRegisteredPlugins.every((pluginId) =>
    activePluginIds.includes(pluginId),
  );
}

function activePluginIdsMissingExpected(activePluginIds, cfg) {
  return cfg.expectedRegisteredPlugins.every(
    (pluginId) => !activePluginIds.includes(pluginId),
  );
}

function failureMessage(error) {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

function escapedRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function waitFor(predicate, timeoutMs, intervalMs = 150) {
  const startedAt = Date.now();
  let last;
  while (Date.now() - startedAt < timeoutMs) {
    last = await predicate();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

async function installInvokeProbe(page) {
  return page.evaluate(() => {
    const target = window.lensElectron;
    if (!target?.invoke) {
      return { ok: false, reason: "window.lensElectron.invoke is unavailable" };
    }
    const w = window;
    if (w.__lensPluginProofInvokeProbe?.installed) {
      return { ok: true, alreadyInstalled: true };
    }
    const original = target.invoke.bind(target);
    const probe = {
      installed: true,
      calls: [],
      forceFailureWire: null,
      original,
    };
    try {
      target.invoke = async (command, args = {}) => {
        probe.calls.push({ command, args, ts: Date.now() });
        if (probe.forceFailureWire === command) {
          throw new Error(`[plugin-proof] forced backend failure for ${command}`);
        }
        return original(command, args);
      };
      w.__lensPluginProofInvokeProbe = probe;
      return { ok: true, alreadyInstalled: false };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

async function setForcedFailure(page, wire, enabled) {
  return page.evaluate(({ nextWire, nextEnabled }) => {
    const proof = window.__lensPluginProof;
    if (proof?.forceBackendFailure) {
      proof.forceBackendFailure(nextWire, nextEnabled);
      return { method: "proof-hook" };
    }
    if (window.__lensPluginProofInvokeProbe) {
      window.__lensPluginProofInvokeProbe.forceFailureWire = nextEnabled ? nextWire : null;
      return { method: "invoke-probe" };
    }
    return { method: "missing", error: "No forceBackendFailure hook or invoke probe found" };
  }, { nextWire: wire, nextEnabled: enabled });
}

async function readInvokeCalls(page, wire) {
  return page.evaluate((targetWire) => {
    const calls = window.__lensPluginProofInvokeProbe?.calls ?? [];
    return calls.filter((call) => call.command === targetWire);
  }, wire);
}

async function readDomState(page, cfg) {
  return page.evaluate((input) => {
    const surfaces = [...document.querySelectorAll(".lens-tile-frame")].map(
      (el) => {
        const text = el.textContent?.replace(/\s+/g, " ").trim() ?? "";
        return {
          id: el.getAttribute("data-surface-id") ?? "",
          kind: el.getAttribute("data-surface-kind") ?? "",
          pluginId: el.getAttribute("data-plugin-id") ?? "",
          extensionId: el.getAttribute("data-extension-id") ?? "",
          extensionSurfaceId: el.getAttribute("data-extension-surface-id") ?? "",
          domSource: el.getAttribute("data-plugin-source") ?? "",
          title:
            el.querySelector(".lens-tile-frame-title")?.textContent?.trim() ?? "",
          text: text.slice(0, 800),
          textLength: text.length,
          errorBoundaryCount: el.querySelectorAll(
            "[data-region-error], .region-error-boundary, .lens-region-error",
          ).length,
        };
      },
    );
    const proof = window.__lensPluginProof;
    const markerValue =
      typeof proof?.manifestSourceMarker === "function"
        ? proof.manifestSourceMarker()
        : proof?.manifestSourceMarker;
    const activePluginIds = Array.isArray(proof?.activePluginIds)
      ? proof.activePluginIds
      : [];
    const hookSource =
      proof?.source?.(input.pluginId) ??
      proof?.manifestSource?.(input.pluginId) ??
      proof?.extensions?.[input.pluginId]?.source ??
      null;
    const toasts = [...document.querySelectorAll(".lens-toast")].map((el) => ({
      tone: el.getAttribute("data-lens-tone") ?? "",
      text: el.textContent?.replace(/\s+/g, " ").trim() ?? "",
    }));
    return {
      url: location.href,
      surfaces,
      toasts,
      hookSource,
      manifestSourceMarker: markerValue ?? null,
      activePluginIds,
      bodyText: document.body?.innerText?.replace(/\s+/g, " ").trim().slice(0, 1200) ?? "",
    };
  }, cfg);
}

async function readManifestSource(page, cfg, targetSurface) {
  const state = await readDomState(page, cfg);
  return {
    source: state.hookSource,
    domSource: targetSurface?.domSource || "",
    marker: state.manifestSourceMarker,
  };
}

async function clickByText(page, candidates) {
  return page.evaluate((texts) => {
    const normalized = texts.map((text) => text.toLowerCase());
    const clickables = [
      ...document.querySelectorAll(
        "button, [role='button'], a, .lens-rail-nav-item, .lens-rail-label, .lens-rail-group-toggle",
      ),
    ];
    for (const el of clickables) {
      const text = el.textContent?.replace(/\s+/g, " ").trim().toLowerCase() ?? "";
      if (!text) continue;
      if (normalized.some((candidate) => text === candidate || text.includes(candidate))) {
        el.click();
        return { clicked: true, text };
      }
    }
    return { clicked: false, tried: texts };
  }, candidates);
}

async function openExtensionsPage(page) {
  await clickByText(page, ["Extensions"]);
  await sleep(SETTLE_MS);
  await clickByText(page, ["Open Extensions", "Extensions"]);
  await sleep(SETTLE_MS);
}

async function openTargetSurface(page, cfg) {
  const before = await readDomState(page, cfg);
  const existing = selectTargetSurface(before.surfaces, cfg);
  if (existing) return { method: "already-mounted", surface: existing };

  const hookOpened = await page.evaluate((input) => {
    const proof = window.__lensPluginProof;
    if (!proof?.openSurface) return false;
    proof.openSurface(input.pluginId, input.surfaceId);
    return true;
  }, cfg);
  if (hookOpened) {
    await sleep(SETTLE_MS);
  } else {
    await openExtensionsPage(page);
    const opened = await clickByText(page, [
      `Open ${cfg.label}`,
      `Open ${cfg.surfaceId}`,
      cfg.label,
    ]);
    if (!opened.clicked) {
      return {
        method: "not-opened",
        error:
          `Could not find a proof hook or Extensions-page control for ${cfg.pluginId}/${cfg.surfaceId}`,
      };
    }
  }

  const surface = await waitFor(async () => {
    const state = await readDomState(page, cfg);
    const selected = selectTargetSurface(state.surfaces, cfg);
    return isSurfaceVisiblyMounted(selected) ? selected : null;
  }, STEP_TIMEOUT);
  return { method: hookOpened ? "proof-hook" : "extensions-page", surface };
}

async function triggerStatus(page, cfg) {
  const hookTriggered = await page.evaluate((input) => {
    const proof = window.__lensPluginProof;
    if (proof?.invokeStatus) {
      proof.invokeStatus(input.pluginId, input.surfaceId);
      return true;
    }
    if (proof?.triggerStatus) {
      proof.triggerStatus(input.pluginId, input.surfaceId);
      return true;
    }
    return false;
  }, cfg);
  if (hookTriggered) return { method: "proof-hook" };

  const selectorResult = await page.evaluate((input) => {
    const selectors = [
      `[data-plugin-proof-action='${input.statusVerb}']`,
      `[data-plugin-proof-action='${input.surfaceId}:${input.statusVerb}']`,
      `[data-testid='${input.surfaceId}-${input.statusVerb}']`,
      `[data-testid='${input.surfaceId}-refresh-${input.statusVerb}']`,
      `[data-testid='${input.surfaceId}-refresh']`,
      "[data-plugin-proof-action='status']",
      "[data-testid='plugin-status']",
      "[data-testid='nexus-status']",
      "[data-testid='nexus-refresh-status']",
      "[data-testid='nexus-refresh']",
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el instanceof HTMLElement) {
        el.click();
        return { clicked: true, selector };
      }
    }
    return { clicked: false };
  }, cfg);
  if (selectorResult.clicked) return { method: selectorResult.selector };

  const textResult = await clickByText(page, [
    "Refresh status",
    "Status",
    "Retry",
    "Refresh",
  ]);
  return textResult.clicked
    ? { method: `text:${textResult.text}` }
    : { method: "missing-trigger", error: "No status trigger hook/selector found" };
}

async function triggerStatusPath(page, cfg) {
  const trigger = await triggerStatus(page, cfg);
  if (!trigger.error) return trigger;
  const closed = await closeTargetSurface(page, cfg);
  const reopened = await openTargetSurface(page, cfg);
  return {
    method: "remount-surface",
    closed,
    reopened: {
      method: reopened.method,
      surface: reopened.surface ?? null,
      error: reopened.error,
    },
    error: reopened.error,
  };
}

async function closeTargetSurface(page, cfg) {
  return page.evaluate((input) => {
    const frames = [...document.querySelectorAll(".lens-tile-frame")];
    const target = frames.find((el) => {
      const id = el.getAttribute("data-surface-id") ?? "";
      const title =
        el.querySelector(".lens-tile-frame-title")?.textContent?.trim() ?? "";
      const text = el.textContent ?? "";
      return (
        el.getAttribute("data-surface-kind") === "extension" &&
        `${id} ${title} ${text}`.toLowerCase().includes(input.surfaceId.toLowerCase())
      );
    });
    const button = target?.querySelector(
      ".lens-tile-frame-actions button[aria-label^='Close'], .lens-tile-frame-actions button[title^='Close']",
    );
    if (button instanceof HTMLElement) {
      button.click();
      return true;
    }
    return false;
  }, cfg);
}

async function disablePlugin(page, cfg) {
  const hookDisabled = await page.evaluate((input) => {
    const proof = window.__lensPluginProof;
    if (!proof?.disablePlugin) return false;
    return Promise.resolve(proof.disablePlugin(input.pluginId)).then(() => true);
  }, cfg);
  if (hookDisabled) return { method: "proof-hook" };

  await openExtensionsPage(page);
  const selectorResult = await page.evaluate((input) => {
    const selectors = [
      `[data-plugin-disable='${input.pluginId}']`,
      `[data-testid='disable-${input.pluginId}']`,
      `[data-testid='plugin-disable-${input.pluginId}']`,
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el instanceof HTMLElement) {
        el.click();
        return { clicked: true, selector };
      }
    }
    return { clicked: false };
  }, cfg);
  if (selectorResult.clicked) return { method: selectorResult.selector };
  const textResult = await clickByText(page, [`Disable ${cfg.label}`, "Disable"]);
  return textResult.clicked
    ? { method: `text:${textResult.text}` }
    : { method: "missing-trigger", error: "No disable hook/selector found" };
}

async function enablePlugin(page, cfg) {
  const hookEnabled = await page.evaluate((input) => {
    const proof = window.__lensPluginProof;
    if (!proof?.enablePlugin) return false;
    return Promise.resolve(proof.enablePlugin(input.pluginId)).then(() => true);
  }, cfg);
  if (hookEnabled) return { method: "proof-hook" };

  await openExtensionsPage(page);
  const selectorResult = await page.evaluate((input) => {
    const selectors = [
      `[data-plugin-enable='${input.pluginId}']`,
      `[data-testid='enable-${input.pluginId}']`,
      `[data-testid='plugin-enable-${input.pluginId}']`,
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el instanceof HTMLElement) {
        el.click();
        return { clicked: true, selector };
      }
    }
    return { clicked: false };
  }, cfg);
  if (selectorResult.clicked) return { method: selectorResult.selector };
  const textResult = await clickByText(page, [`Enable ${cfg.label}`, "Enable"]);
  return textResult.clicked
    ? { method: `text:${textResult.text}` }
    : { method: "missing-trigger", error: "No enable hook/selector found" };
}

async function assertRawWireSucceeds(page, wire) {
  return page.evaluate(async (command) => {
    try {
      const result = await window.lensElectron?.invoke?.(command, {});
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }, wire);
}

async function runSelfTest() {
  const cfg = configFromEnv({
    LENS_PLUGIN_ID: "lens.nexus",
    LENS_PLUGIN_STATUS_VERB: "status",
  });
  assert.equal(cfg.statusWire, "nexus.status");
  assert.equal(
    surfaceMatches(
      {
        id: "extension:lens.nexus:nexus:main",
        kind: "extension",
        title: "Nexus",
        text: "",
      },
      cfg,
    ),
    true,
  );
  assert.equal(
    surfaceMatches(
      {
        id: "extension:lens.other:dashboard:main",
        kind: "extension",
        title: "Other",
        text: "",
      },
      cfg,
    ),
    false,
  );
  assert.equal(isSurfaceVisiblyMounted({ kind: "extension", textLength: 30, errorBoundaryCount: 0 }), true);
  assert.equal(isSurfaceVisiblyMounted({ kind: "extension", textLength: 0, errorBoundaryCount: 0 }), false);
  assert.equal(manifestSourceIsProven({ source: "manifest" }), true);
  assert.equal(manifestSourceIsProven({ domSource: "manifest" }), true);
  assert.equal(manifestSourceIsProven({ source: "bundled" }), false);
  const generalized = configFromInputs(
    {
      LENS_PLUGIN_ID: "lens.action-board",
      LENS_PLUGIN_LABEL: "Action Board",
      LENS_PLUGIN_EXPECTED_SURFACES: "action-board,action-board-projects",
      LENS_PLUGIN_EXPECTED_VERBS: "status,list",
    },
    [
      "--cdp-url=http://127.0.0.1:9333",
      "--namespace=actions",
      "--surface-id=action-board",
      "--status-verb=status",
      "--manifest-source=manifest",
      "--expected-surface=action-board-calendar",
      "--expected-verb=sync",
    ],
    {
      expectedSurfaces: ["action-board-list"],
      expectedVerbs: ["capture"],
    },
  );
  assert.equal(generalized.cdpUrl, "http://127.0.0.1:9333");
  assert.equal(generalized.pluginId, "lens.action-board");
  assert.equal(generalized.namespace, "actions");
  assert.equal(generalized.surfaceId, "action-board");
  assert.deepEqual(generalized.expectedSurfaces, [
    "action-board-list",
    "action-board",
    "action-board-projects",
    "action-board-calendar",
  ]);
  assert.deepEqual(generalized.expectedVerbs, ["capture", "status", "list", "sync"]);
  assert.deepEqual(generalized.expectedWires, [
    "actions.capture",
    "actions.status",
    "actions.list",
    "actions.sync",
  ]);
  console.log("SELF_TEST_PASS");
}

async function runLive() {
  const cfg = configFromEnv();
  let browser;
  try {
    browser = await chromium.connectOverCDP(cfg.cdpUrl);
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          verdict: "CDP_CONNECT_FAILED",
          cdpUrl: cfg.cdpUrl,
          error: failureMessage(error),
          hint:
            "Launch Lens Electron with --remote-debugging-port=9222 per CLAUDE.md, then rerun this script.",
        },
        null,
        2,
      ),
    );
    process.exit(2);
  }
  const page = browser.contexts()[0]?.pages()[0];
  if (!page) {
    console.error("NO_PAGE — is Electron running with --remote-debugging-port=9222?");
    process.exit(2);
  }

  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const steps = [];
  const errors = [];
  const addStep = (step, data = {}) => steps.push({ step, ...data });
  const addError = (step, error) => errors.push({ step, error: failureMessage(error) });

  const probe = await installInvokeProbe(page);
  addStep("install-invoke-probe", probe);

  const openResult = await openTargetSurface(page, cfg);
  addStep("open-surface", {
    method: openResult.method,
    surface: openResult.surface ?? null,
  });
  if (openResult.error) addError("open-surface", openResult.error);
  if (!isSurfaceVisiblyMounted(openResult.surface)) {
    addError("open-surface", "Target extension surface did not mount visibly");
  }

  const manifestSource = await readManifestSource(page, cfg, openResult.surface);
  addStep("manifest-source", manifestSource);
  if (!manifestSourceIsProven(manifestSource, cfg)) {
    addError(
      "manifest-source",
      `Missing manifest-fed proof marker. Expected registered plugins: ${cfg.expectedRegisteredPlugins.join(", ")}`,
    );
  }

  const trigger = await triggerStatus(page, cfg);
  addStep("trigger-status", trigger);
  const rawStatus = await assertRawWireSucceeds(page, cfg.statusWire);
  addStep("status-round-trip", {
    wire: cfg.statusWire,
    rawStatus,
  });
  if (!rawStatus.ok) {
    addError(
      "status-round-trip",
      `${cfg.statusWire} did not dispatch: ${rawStatus.message}`,
    );
  }

  const forceOn = await setForcedFailure(page, cfg.statusWire, true);
  addStep("force-backend-failure-on", forceOn);
  if (forceOn.error) addError("force-backend-failure-on", forceOn.error);
  const failureTrigger = await triggerStatusPath(page, cfg);
  addStep("trigger-forced-failure", failureTrigger);
  if (failureTrigger.error) addError("trigger-forced-failure", failureTrigger.error);
  const failurePattern = new RegExp(
    `forced backend failure|plugin-proof|ctx\\.fail|${escapedRegExp(cfg.statusWire)}`,
    "i",
  );
  const afterFailureState = await waitFor(async () => {
    const state = await readDomState(page, cfg);
    const toast = state.toasts.find(
      (item) => item.tone === "error" && failurePattern.test(item.text),
    );
    const hasFailureText = failurePattern.test(state.bodyText);
    return toast || hasFailureText ? state : null;
  }, STEP_TIMEOUT);
  const forceOff = await setForcedFailure(page, cfg.statusWire, false);
  addStep("force-backend-failure-off", forceOff);
  const settledFailureState = afterFailureState ?? (await readDomState(page, cfg));
  const errorToast = settledFailureState.toasts.find(
    (toast) => toast.tone === "error" && failurePattern.test(toast.text),
  );
  const targetAfterFailure = selectTargetSurface(settledFailureState.surfaces, cfg);
  addStep("forced-failure-visible", {
    errorToast,
    bodyTextMatched: failurePattern.test(settledFailureState.bodyText),
    surface: targetAfterFailure,
  });
  if (!afterFailureState) {
    addError("forced-failure-visible", "Forced backend failure did not render a ctx.fail toast/error");
  }
  if (!isSurfaceVisiblyMounted(targetAfterFailure)) {
    addError("forced-failure-visible", "Surface blanked or error-boundaried after forced backend failure");
  }

  const disable = await disablePlugin(page, cfg);
  addStep("disable-plugin", disable);
  if (disable.error) addError("disable-plugin", disable.error);
  const stateAfterDisable = await waitFor(async () => {
    const state = await readDomState(page, cfg);
    return activePluginIdsMissingExpected(state.activePluginIds, cfg) ? state : null;
  }, STEP_TIMEOUT);
  addStep("disable-effects", {
    activePluginIds: stateAfterDisable?.activePluginIds ?? null,
    marker: stateAfterDisable?.manifestSourceMarker ?? null,
  });
  if (!stateAfterDisable) {
    addError("disable-effects", "activePluginIds did not drop the plugin after disable");
  }

  const enable = await enablePlugin(page, cfg);
  addStep("enable-plugin", enable);
  if (enable.error) addError("enable-plugin", enable.error);
  const stateAfterEnable = await waitFor(async () => {
    const state = await readDomState(page, cfg);
    return activePluginIdsHaveExpected(state.activePluginIds, cfg) ? state : null;
  }, STEP_TIMEOUT);
  addStep("enable-effects", {
    activePluginIds: stateAfterEnable?.activePluginIds ?? null,
    marker: stateAfterEnable?.manifestSourceMarker ?? null,
  });
  if (!stateAfterEnable) {
    addError("enable-effects", "activePluginIds did not restore the plugin after enable");
  }

  await closeTargetSurface(page, cfg);

  const relevantConsole = consoleErrors.filter(
    (text) => !/\[plugin-proof\] forced backend failure/i.test(text),
  );
  const relevantPage = pageErrors.filter(
    (text) => !/\[plugin-proof\] forced backend failure/i.test(text),
  );
  if (relevantPage.length > 0) addError("page-errors", relevantPage.join("\n"));

  const pass = errors.length === 0;
  console.log(
    JSON.stringify(
      {
        verdict: pass
          ? "PASS — plugin mechanics proof complete"
          : "REVIEW — plugin mechanics proof blocked/failed",
        target: cfg,
        steps,
        errors,
        relevantPageErrors: relevantPage,
        relevantConsoleErrors: relevantConsole.slice(0, 8),
      },
      null,
      2,
    ),
  );
  process.exit(pass ? 0 : 1);
}

if (process.argv.includes("--self-test")) {
  await runSelfTest();
} else {
  await runLive();
}
