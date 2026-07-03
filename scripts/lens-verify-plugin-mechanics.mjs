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
//   LENS_PLUGIN_ID=lens.nexus
//   LENS_PLUGIN_SURFACE_ID=nexus
//   LENS_PLUGIN_LABEL=Nexus
//   LENS_PLUGIN_STATUS_VERB=status
//   LENS_PLUGIN_CDP_URL=http://127.0.0.1:9222

import assert from "node:assert/strict";
import { chromium } from "playwright";

const DEFAULTS = Object.freeze({
  cdpUrl: "http://127.0.0.1:9222",
  pluginId: "lens.nexus",
  surfaceId: "nexus",
  label: "Nexus",
  statusVerb: "status",
});

const STEP_TIMEOUT = 10_000;
const SETTLE_MS = 350;

function configFromEnv(env = process.env) {
  const pluginId = env.LENS_PLUGIN_ID || DEFAULTS.pluginId;
  const statusVerb = env.LENS_PLUGIN_STATUS_VERB || DEFAULTS.statusVerb;
  return {
    cdpUrl: env.LENS_PLUGIN_CDP_URL || DEFAULTS.cdpUrl,
    pluginId,
    surfaceId: env.LENS_PLUGIN_SURFACE_ID || DEFAULTS.surfaceId,
    label: env.LENS_PLUGIN_LABEL || DEFAULTS.label,
    statusVerb,
    statusWire: `${pluginId.split(".").pop()}.${statusVerb}`,
  };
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
      haystack.includes(cfg.label.toLowerCase()))
  );
}

function selectTargetSurface(surfaces, cfg) {
  return surfaces.find((surface) => surfaceMatches(surface, cfg)) ?? null;
}

function isSurfaceVisiblyMounted(surface) {
  return Boolean(
    surface &&
      surface.kind === "extension" &&
      surface.textLength > 20 &&
      surface.errorBoundaryCount === 0,
  );
}

function manifestSourceIsProven(source) {
  return source?.source === "manifest" || source?.domSource === "manifest";
}

function failureMessage(error) {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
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

async function setForcedFailure(page, wire) {
  await page.evaluate((nextWire) => {
    if (window.__lensPluginProofInvokeProbe) {
      window.__lensPluginProofInvokeProbe.forceFailureWire = nextWire;
    }
  }, wire);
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
      bodyText: document.body?.innerText?.replace(/\s+/g, " ").trim().slice(0, 1200) ?? "",
    };
  }, cfg);
}

async function readManifestSource(page, cfg, targetSurface) {
  const state = await readDomState(page, cfg);
  return {
    source: state.hookSource,
    domSource: targetSurface?.domSource || "",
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
    return selectTargetSurface(state.surfaces, cfg);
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

  const selectorResult = await page.evaluate(() => {
    const selectors = [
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
  });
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
    proof.disablePlugin(input.pluginId);
    return true;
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
    proof.enablePlugin(input.pluginId);
    return true;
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

async function assertRawWireFails(page, wire) {
  return page.evaluate(async (command) => {
    try {
      await window.lensElectron?.invoke?.(command, {});
      return { failed: false };
    } catch (error) {
      return {
        failed: true,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }, wire);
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
  if (!probe.ok) addError("install-invoke-probe", probe.reason);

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
  if (!manifestSourceIsProven(manifestSource)) {
    addError(
      "manifest-source",
      "Missing manifest-fed proof marker. Expose window.__lensPluginProof.source(pluginId)==='manifest' or data-plugin-source='manifest' on the mounted tile.",
    );
  }

  const initialStatusCalls = (await readInvokeCalls(page, cfg.statusWire)).length;
  if (initialStatusCalls === 0) {
    const trigger = await triggerStatus(page, cfg);
    addStep("trigger-status", trigger);
    if (trigger.error) addError("trigger-status", trigger.error);
  }
  const statusCall = await waitFor(async () => {
    const calls = await readInvokeCalls(page, cfg.statusWire);
    return calls.length > initialStatusCalls ? calls.at(-1) : null;
  }, STEP_TIMEOUT);
  addStep("status-round-trip", {
    wire: cfg.statusWire,
    call: statusCall,
  });
  if (!statusCall) {
    addError(
      "status-round-trip",
      `No renderer ctx.backend.invoke('${cfg.statusVerb}') call observed as ${cfg.statusWire}`,
    );
  }

  await setForcedFailure(page, cfg.statusWire);
  const failureCallCount = (await readInvokeCalls(page, cfg.statusWire)).length;
  const failureTrigger = await triggerStatus(page, cfg);
  addStep("trigger-forced-failure", failureTrigger);
  if (failureTrigger.error) addError("trigger-forced-failure", failureTrigger.error);
  const failedCall = await waitFor(async () => {
    const calls = await readInvokeCalls(page, cfg.statusWire);
    return calls.length > failureCallCount ? calls.at(-1) : null;
  }, STEP_TIMEOUT);
  await setForcedFailure(page, null);
  const afterFailureState = await readDomState(page, cfg);
  const errorToast = afterFailureState.toasts.find((toast) => toast.tone === "error");
  const targetAfterFailure = selectTargetSurface(afterFailureState.surfaces, cfg);
  addStep("forced-failure-visible", {
    call: failedCall,
    errorToast,
    surface: targetAfterFailure,
  });
  if (!failedCall) addError("forced-failure-visible", "Forced backend failure did not trigger a backend call");
  if (!errorToast) addError("forced-failure-visible", "Forced backend failure did not render an error toast via ctx.fail");
  if (!isSurfaceVisiblyMounted(targetAfterFailure)) {
    addError("forced-failure-visible", "Surface blanked or error-boundaried after forced backend failure");
  }

  const disable = await disablePlugin(page, cfg);
  addStep("disable-plugin", disable);
  if (disable.error) addError("disable-plugin", disable.error);
  await sleep(SETTLE_MS);
  const stateAfterDisable = await readDomState(page, cfg);
  const surfaceAfterDisable = selectTargetSurface(stateAfterDisable.surfaces, cfg);
  const wireAfterDisable = await assertRawWireFails(page, cfg.statusWire);
  addStep("disable-effects", {
    surfacePresent: Boolean(surfaceAfterDisable),
    wireAfterDisable,
  });
  if (surfaceAfterDisable) addError("disable-effects", "Target surface stayed mounted after plugin disable");
  if (!wireAfterDisable.failed) addError("disable-effects", `${cfg.statusWire} still dispatches after plugin disable`);

  const enable = await enablePlugin(page, cfg);
  addStep("enable-plugin", enable);
  if (enable.error) addError("enable-plugin", enable.error);
  await sleep(SETTLE_MS);
  const wireAfterEnable = await assertRawWireSucceeds(page, cfg.statusWire);
  addStep("enable-effects", { wireAfterEnable });
  if (!wireAfterEnable.ok) addError("enable-effects", `${cfg.statusWire} did not dispatch after plugin re-enable: ${wireAfterEnable.message}`);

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
