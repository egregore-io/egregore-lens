// src/lib/interactionLog.test.ts
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  interactionLoggingBuildEnabled,
  logInteraction,
  recentInteractions,
  sanitizeInteractionDetails,
} from "./interactionLog";

// This repo runs tests in the `node` environment (no jsdom — DOM-ish suites use
// react-dom/server `renderToStaticMarkup`). So the DOM-dependent surface of the
// recorder (installInteractionLogging's window listeners + window.__lensInteractions)
// is proven by the Playwright app smoke in Task 2. Here we guard the PURE
// rolling-history contract that needs no DOM.
test("logInteraction records to the rolling history; recentInteractions reads it back newest-last", () => {
  logInteraction("test", "alpha", { a: 1 });
  logInteraction("test", "beta");
  const recent = recentInteractions(5);

  const alpha = recent.find((e) => e.category === "test" && e.message === "alpha");
  assert.ok(alpha);
  assert.deepEqual(alpha?.details, { a: 1 });

  // newest entries land at the end of the rolling window.
  const iAlpha = recent.findIndex((e) => e.message === "alpha");
  const iBeta = recent.findIndex((e) => e.message === "beta");
  assert.ok(iBeta > iAlpha);
});

test("interaction logging env gate can disable dev listeners for performance tests", () => {
  assert.equal(interactionLoggingBuildEnabled({ DEV: false }), false);
  assert.equal(interactionLoggingBuildEnabled({ DEV: false, VITE_LENS_PRESERVE_LOGGING: "1" }), true);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true }), true);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true, VITE_LENS_INTERACTION_LOGS: "" }), true);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true, VITE_LENS_INTERACTION_LOGS: "0" }), false);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true, VITE_LENS_INTERACTION_LOGS: "false" }), false);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true, VITE_LENS_INTERACTION_LOGS: "off" }), false);
  assert.equal(interactionLoggingBuildEnabled({ DEV: true, VITE_LENS_DEV_LOGS: "off" }), false);
  assert.equal(
    interactionLoggingBuildEnabled({
      DEV: false,
      VITE_LENS_PRESERVE_LOGGING: "1",
      VITE_LENS_DEV_LOGS: "off",
    }),
    false,
  );
});

test("sanitizeInteractionDetails strips clicked element text and titles before forwarding", () => {
  const cleaned = sanitizeInteractionDetails({
    tag: "button",
    role: "button",
    text: "Private message text",
    title: "Secret Session Title",
    testid: "msg-row",
    nested: { text: "nested text", title: "nested title", cls: "lens-msg" },
  });
  assert.deepEqual(cleaned, {
    tag: "button",
    role: "button",
    testid: "msg-row",
    nested: { cls: "lens-msg" },
  });
});
