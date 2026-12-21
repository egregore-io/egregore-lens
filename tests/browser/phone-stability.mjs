// phone and remote stability, one test per checklist line.
// Run (namespaced, see phone-stability-ns.sh): LENS_TEST_DIST=dist sh tests/browser/phone-stability-ns.sh
// Optional: LENS_PHONE_STABILITY_ONLY=1,6 runs some lines; LENS_PHONE_STABILITY_SHOTS=<dir> saves screenshots.
//
// The production bundle runs in Chromium with phone emulation (390x844, touch,
// isMobile, DPR 3) against the shipped phone transport, the shipped desktop
// mobile server/peer, and a Gateway-shaped relay (phone-stability-harness.mjs).
// Network faults are real packet faults on the private loopback (tc netem),
// which is why this runs inside its own network namespace.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import {
  AGENT, assertOnce, banner, closePhones, composer, main, openChat, pendingCount, root, rowCount, send, session, startChain,
} from "./phone-stability-harness.mjs";

const dist = resolve(root, process.env.LENS_TEST_DIST || "dist");
const only = new Set((process.env.LENS_PHONE_STABILITY_ONLY || "1,2,3,4,5,6").split(",").map(Number));
const shots = process.env.LENS_PHONE_STABILITY_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const verbose = process.env.LENS_PHONE_STABILITY_VERBOSE === "1";
const info = console.info;
// The desktop peer logs every RPC; keep the gate's output to its own verdicts.
console.info = (...args) => { if (verbose || !/^lens-/.test(String(args[0]))) info(...args); };

const results = [];
async function shot(page, name) {
  if (shots) await page.screenshot({ path: join(shots, name + ".png") });
}

/** tc netem on the namespace's loopback. Needs CAP_NET_ADMIN (the namespace). */
function netem(spec) {
  try { execFileSync("tc", ["qdisc", "del", "dev", "lo", "root"], { stdio: "ignore" }); } catch {}
  if (spec) execFileSync("tc", ["qdisc", "add", "dev", "lo", "root", "netem", ...spec.split(" ")]);
}
function requireNamespace() {
  try { netem("delay 1ms"); netem(null); }
  catch { throw new Error("phone-stability needs a private network namespace: run tests/browser/phone-stability-ns.sh"); }
}

const ERRORS = /Could not|Check delivery|Lens disconnected|Not delivered|Delivery unknown|went wrong/i;
async function noStickyError(page) {
  // "Connected" is shown for 3s after a recovery, then the bar hides.
  await page.waitForFunction(() => document.querySelector(".lens-connection")?.hidden === true, null, { timeout: 8000 });
  const text = await page.locator("body").innerText();
  assert(!ERRORS.test(text), "Error text stayed on screen: " + text.match(ERRORS)?.[0]);
}
async function rowsOnce(page, texts) {
  for (const text of texts) {
    // Settled: in the transcript exactly once, not in the in-progress strip,
    // on three reads in a row (a row swap mid-render reads as 0 or 2 briefly).
    let stable = 0, rows = 0, pending = 0;
    for (let i = 0; i < 150 && stable < 3; i++) {
      rows = await rowCount(page, text);
      pending = await pendingCount(page, text);
      stable = rows === 1 && pending === 0 ? stable + 1 : 0;
      if (stable < 3) await page.waitForTimeout(100);
    }
    assert.equal(rows, 1, `"${text}" rendered ${rows} times`);
    assert.equal(pending, 0, `"${text}" still pending`);
  }
}
async function settledAt(page) {
  // Let the phone prove its link: the bar is hidden while connected.
  await page.waitForFunction(() => document.querySelector(".lens-connection")?.dataset.state === "connected", null, { timeout: 15000 });
}

// ---- Line 1: PWA backgrounding and foregrounding ------------------------------
async function hide(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
  });
}
async function show(page) {
  await page.evaluate(() => {
    delete document.visibilityState;
    delete document.hidden;
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** OS suspension: the page lifecycle goes frozen and its main thread runs
 * no JavaScript (timers, socket events and handlers wait) until resumed. */
async function freeze(cdp) {
  await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
  await cdp.send("Debugger.enable");
  await cdp.send("Debugger.pause");
}
async function thaw(cdp) {
  await cdp.send("Debugger.resume");
  await cdp.send("Debugger.disable");
  await cdp.send("Page.setWebLifecycleState", { state: "active" });
}

async function line1(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const { context, page } = await openChat(browser, chain.relay.origin, { faults });
    const cdp = await context.newCDPSession(page);
    // A frozen page runs no timers: count 100ms ticks across each freeze.
    await page.evaluate(() => {
      window.__life = { events: [], ticks: 0 };
      for (const type of ["freeze", "resume"]) document.addEventListener(type, () => window.__life.events.push(type));
      setInterval(() => { window.__life.ticks += 1; }, 100);
    });
    const ticks = () => page.evaluate(() => window.__life.ticks);
    const frozenTicks = [];
    await composer(page).fill("Draft kept across background");
    const start = await session(page);

    // Short: hidden for 400ms, never frozen.
    await hide(page);
    await page.waitForTimeout(400);
    await show(page);
    await settledAt(page);
    assert.equal(await composer(page).inputValue(), "Draft kept across background");

    // Long A: frozen 6s while the relay restarts (socket closed under the frozen page).
    await hide(page);
    let t0 = await ticks();
    await freeze(cdp);
    chain.backend.pushAgent("Reply while frozen");
    chain.relay.killAll();
    await new Promise(r => setTimeout(r, 6000));
    await thaw(cdp);
    frozenTicks.push(await ticks() - t0);
    await show(page);
    await settledAt(page);
    await rowsOnce(page, ["Reply while frozen"]);

    // Long B: frozen 6s while the link silently dies (no close ever arrives).
    await hide(page);
    t0 = await ticks();
    await freeze(cdp);
    chain.relay.stall();
    chain.backend.pushAgent("Reply lost on a dead link");
    await new Promise(r => setTimeout(r, 6000));
    await thaw(cdp);
    frozenTicks.push(await ticks() - t0);
    await show(page);
    await settledAt(page);
    await rowsOnce(page, ["Reply lost on a dead link"]);

    const after = await session(page);
    // 6s at 10 ticks/s would be ~60; frozen, the page barely runs.
    assert(frozenTicks.every(n => n <= 10), "Page was not frozen: " + frozenTicks);
    assert.equal(after.loads, 1, "PWA reloaded");
    assert.equal(after.href, start.href, "PWA navigated");
    assert(after.sockets > start.sockets, "Never reconnected after a dead socket");
    assert.equal(await composer(page).inputValue(), "Draft kept across background", "Draft lost");
    await rowsOnce(page, ["Latest submission", "Reply while frozen", "Reply lost on a dead link"]);
    await send(page, "Sent after foreground");
    await rowsOnce(page, ["Sent after foreground"]);
    const once = await assertOnce(chain.backend, chain.relay, "Sent after foreground");
    await noStickyError(page);
    await shot(page, "line1-background-foreground");
    assert.deepEqual(faults, []);
    return { frozenTicks, reconnects: after.sockets - start.sockets, bridges: chain.relay.bridgeCount(), sendAttempts: once.attempts };
  } finally {
    await chain.close();
  }
}

// ---- Line 2: link taps never kill the session ---------------------------------
async function line2(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const { context, page } = await openChat(browser, chain.relay.origin, { faults });
    await settledAt(page);
    const start = await session(page);
    const bridges = chain.relay.bridgeCount();
    const popups = [];
    context.on("page", p => popups.push(p));
    const intact = async label => {
      const now = await session(page);
      assert.equal(now.loads, 1, label + ": reloaded");
      assert.equal(now.href, start.href, label + ": navigated away");
      assert.equal(chain.relay.bridgeCount(), bridges, label + ": socket replaced");
      assert.equal(chain.relay.liveBridges(), 1, label + ": socket lost");
    };
    const backToChat = async () => {
      const close = page.getByRole("button", { name: /^Close/ }).filter({ visible: true });
      if (await close.count()) await close.first().tap();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      if (await main(page).getByText("Latest submission", { exact: true }).isVisible()) return;
      await page.locator(".lens-phone-head").getByRole("button", { name: "Back", exact: true }).tap();
      await main(page).getByText("Latest submission", { exact: true }).waitFor();
    };
    const tapped = [];
    for (const [name, kind] of [["Guide", "http"], ["mail", "mailto"], ["file", "file"], ["notes", "in-app"]]) {
      const before = popups.length;
      const link = kind === "file" || kind === "in-app"
        ? main(page).locator("a[class*='lens-refchip']").filter({ hasText: name }).first()
        : main(page).getByRole("link", { name, exact: true }).first();
      await link.tap();
      await page.waitForTimeout(600);
      await intact(kind);
      tapped.push({ kind, popup: popups.length > before ? popups.at(-1).url() : null });
      for (const popup of popups.splice(0)) await popup.close().catch(() => {});
      await backToChat();
      await intact(kind + " (back)");
    }
    assert.equal(tapped[0].popup, "https://guide.invalid/", "http link did not open outside the PWA");
    // A phone hands mailto: to the mail app; headless opens an empty window.
    assert(tapped[1].popup !== null && !tapped[1].popup.startsWith("http://127.0.0.1"),
      "mailto handled by the PWA document: " + JSON.stringify(tapped[1]));
    assert.equal(tapped[2].popup, null, "file: link left the app");
    assert.equal(tapped[3].popup, null, "in-app path left the app");

    // A tap while a send is in flight: the send lands exactly once.
    chain.backend.hold(true);
    await send(page, "Sent while tapping a link");
    for (let i = 0; i < 50 && chain.backend.heldCount() < 1; i++) await page.waitForTimeout(50);
    assert.equal(chain.backend.heldCount(), 1, "Send never reached the desktop");
    await main(page).getByText("Guide", { exact: true }).first().tap();
    await page.waitForTimeout(400);
    for (const popup of popups.splice(0)) await popup.close().catch(() => {});
    await intact("tap during send");
    chain.backend.hold(false);
    await rowsOnce(page, ["Sent while tapping a link"]);
    const once = await assertOnce(chain.backend, chain.relay, "Sent while tapping a link");
    assert.equal(once.frames, 1, "Send was resent although the socket survived");
    await noStickyError(page);
    await shot(page, "line2-link-taps");
    assert.deepEqual(faults, []);
    return { tapped, sendAttempts: once.attempts, frames: once.frames };
  } finally {
    await chain.close();
  }
}

// ---- Line 3: slow and flaky network, offline then back -------------------------
async function line3(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const { context, page } = await openChat(browser, chain.relay.origin, { faults });
    await settledAt(page);
    const start = await session(page);
    // Slow 3G: 400ms each way, 400 kbit/s.
    netem("delay 400ms rate 400kbit");
    await send(page, "Sent on slow 3G");
    await rowsOnce(page, ["Sent on slow 3G"]);
    // Flapping: a quarter of all packets dropped.
    netem("delay 40ms loss 25%");
    for (const text of ["Flaky one", "Flaky two", "Flaky three"]) await send(page, text);
    await rowsOnce(page, ["Flaky one", "Flaky two", "Flaky three"]);
    netem(null);
    // Let the last reply land before the link goes away.
    for (const text of ["Flaky one", "Flaky two", "Flaky three"]) await assertOnce(chain.backend, chain.relay, text);
    await page.locator(".lens-composer-send:visible").waitFor();
    await page.waitForTimeout(1000);

    // Offline for 6s: every packet dropped, the browser reports no network.
    // (Headless Chromium does not raise online/offline itself; a phone does.)
    netem("loss 100%");
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    const bar = banner(page);
    await page.waitForFunction(() => document.querySelector(".lens-connection")?.hidden === false);
    const offlineState = await bar.evaluate(b => ({ state: b.dataset.state, offline: b.dataset.offline, text: b.textContent }));
    assert.equal(offlineState.offline, "true", "UI does not say it is offline");
    assert.match(offlineState.text, /Disconnected since/, "Offline state not shown honestly");
    await shot(page, "line3-offline");
    const before = chain.backend.log.length;
    await send(page, "Queued while offline");
    await page.waitForTimeout(6000);
    assert.equal(chain.backend.log.length, before, "A send left the phone while offline");
    const heldDraft = await composer(page).inputValue();
    netem(null);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await settledAt(page);
    if (process.env.LENS_PHONE_STABILITY_DEBUG) for (let i = 0; i < 12; i++) {
      console.log("dbg", i, await rowCount(page, "Queued while offline"), await pendingCount(page, "Queued while offline"),
        await banner(page).evaluate(b => b.dataset.state), chain.backend.transcript.some(r => r.text === "Queued while offline"),
        JSON.stringify(await composer(page).inputValue()), await page.locator("[class*=lens-composer-auxbar]:visible").allInnerTexts());
      await page.waitForTimeout(1000);
    }
    await rowsOnce(page, ["Queued while offline"]);
    const once = await assertOnce(chain.backend, chain.relay, "Queued while offline");
    assert.equal(once.attempts, 1, "Queued send delivered more than once");
    for (const text of ["Sent on slow 3G", "Flaky one", "Flaky two", "Flaky three"]) {
      assert.equal(chain.backend.delivery((await assertOnce(chain.backend, chain.relay, text)).clientMessageId).delivered, 1);
    }
    const after = await session(page);
    assert.equal(after.loads, 1, "PWA reloaded");
    assert.equal(after.href, start.href);
    await noStickyError(page);
    await shot(page, "line3-back-online");
    assert.deepEqual(faults, []);
    return { offlineBanner: offlineState.text, heldDraft, queuedAttempts: once.attempts, reconnects: after.sockets - start.sockets };
  } finally {
    netem(null);
    await chain.close();
  }
}

// ---- Line 4: two devices on the same chat --------------------------------------
async function scroller(page) {
  // The transcript's own scroller: the nearest scrolling ancestor of a row.
  return main(page).getByText("Latest submission", { exact: true }).first().evaluateHandle(row => {
    for (let el = row.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
    }
    return null;
  });
}
async function line4(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const a = await openChat(browser, chain.relay.origin, { faults, label: "A" });
    const b = await openChat(browser, chain.relay.origin, { faults, label: "B" });
    await settledAt(a.page);
    await settledAt(b.page);
    await composer(b.page).fill("B's own draft");
    // B reads older history; A stays at the latest row.
    const bScroll = await scroller(b.page);
    assert(await bScroll.evaluate(el => !!el), "No scrollable transcript on B");
    // A real finger drag upward through history, not a scripted scrollTop.
    const touch = await b.context.newCDPSession(b.page);
    const box = await bScroll.evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    const drag = async (from, to) => {
      const x = Math.round(box.x);
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from }] });
      for (let i = 1; i <= 8; i++) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(from + (to - from) * i / 8) }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await b.page.waitForTimeout(150);
    };
    for (let i = 0; i < 4; i++) await drag(250, 650);
    await b.page.waitForTimeout(500);
    const bTop = await bScroll.evaluate(el => el.scrollTop);
    const bBottom = await bScroll.evaluate(el => el.scrollHeight - el.clientHeight);
    assert(bBottom - bTop > 600, `B did not scroll into history (top ${bTop} of ${bBottom})`);

    await send(a.page, "From device A");
    await rowsOnce(a.page, ["From device A"]);
    await b.page.waitForTimeout(800);
    assert.equal(await bScroll.evaluate(el => el.scrollTop), bTop, "B was pulled away from what it was reading");
    assert.equal(await composer(b.page).inputValue(), "B's own draft", "B's draft changed");
    assert.equal(await composer(a.page).inputValue(), "", "A's composer kept the sent text");
    // B's history view loaded the new row (counted in the DOM, off screen).
    await rowsOnce(b.page, ["From device A"]);
    for (let i = 0; i < 8; i++) await drag(650, 200);

    await composer(a.page).fill("A's next draft");
    await composer(b.page).fill("");
    await send(b.page, "From device B");
    await rowsOnce(b.page, ["From device B"]);
    await rowsOnce(a.page, ["From device B", "From device A"]);
    assert.equal(await composer(a.page).inputValue(), "A's next draft", "A's draft changed");
    const aOnce = await assertOnce(chain.backend, chain.relay, "From device A");
    const bOnce = await assertOnce(chain.backend, chain.relay, "From device B");
    assert.notEqual(aOnce.bridges[0], bOnce.bridges[0], "Both sends came over one socket");
    for (const { page } of [a, b]) {
      assert.equal((await session(page)).loads, 1);
      await noStickyError(page);
    }
    await shot(a.page, "line4-device-a");
    await shot(b.page, "line4-device-b");
    assert.deepEqual(faults, []);
    return { bScrollTop: bTop, bScrollBottom: bBottom, aAttempts: aOnce.attempts, bAttempts: bOnce.attempts };
  } finally {
    await chain.close();
  }
}

// ---- Line 5: relay reconnect resends in-flight messages exactly once -----------
async function line5(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const { page } = await openChat(browser, chain.relay.origin, { faults });
    await settledAt(page);
    // Case A: the desktop already holds the prompt when the relay dies
    // (its reply is lost with the socket).
    chain.backend.hold(true);
    await send(page, "In flight one");
    for (let i = 0; i < 60 && chain.backend.heldCount() < 1; i++) await page.waitForTimeout(50);
    assert.equal(chain.backend.heldCount(), 1, "Prompt never reached the desktop");
    chain.relay.killAll();
    for (let i = 0; i < 100 && chain.backend.heldCount() < 2; i++) await page.waitForTimeout(100);
    assert.equal(chain.backend.heldCount(), 2, "Prompt was not resent after the reconnect");
    chain.backend.hold(false);
    await rowsOnce(page, ["In flight one"]);
    const one = await assertOnce(chain.backend, chain.relay, "In flight one", { resent: true });
    // Case B: the relay swallowed the prompt; it never reached the desktop.
    chain.relay.stall();
    await send(page, "Lost before the desktop");
    for (let i = 0; i < 40 && !chain.relay.frames.some(f => f.command === "nexus.prompt" &&
      !chain.backend.journal.has(f.clientMessageId)); i++) await page.waitForTimeout(50);
    assert.equal(chain.backend.log.length, 2, "Swallowed prompt reached the desktop");
    chain.relay.killAll();
    await rowsOnce(page, ["Lost before the desktop"]);
    const lost = await assertOnce(chain.backend, chain.relay, "Lost before the desktop");
    assert.equal(lost.attempts, 1, "Swallowed prompt was not delivered exactly once");
    assert.equal(lost.frames, 2, "Swallowed prompt was not resent");
    for (const r of [one]) {
      assert.equal(r.attempts, 2, "Server never saw the resend");
      assert.equal(r.bridges.length, 2, "Resend did not cross a new socket");
    }
    // Same frame id and clientMessageId on both sockets.
    const sameFrame = [one, lost].every(r => {
      const frames = chain.relay.frames.filter(f => f.clientMessageId === r.clientMessageId);
      return new Set(frames.map(f => f.id)).size === 1;
    });
    assert(sameFrame, "Resend was not the original frame");
    assert.equal((await session(page)).loads, 1);
    await noStickyError(page);
    await shot(page, "line5-relay-reconnect");
    assert.deepEqual(faults, []);
    return { inFlight: one, lostBeforeDesktop: lost };
  } finally {
    await chain.close();
  }
}

// ---- Line 6: Send is never held; later sends queue behind a held one ---------
// the rule: a send goes out immediately. Send A, cut the link while A waits
// for its reply, send B and C straight away, restore: A, B, C arrive once each,
// in order, and Send was never disabled with text in the box.
async function watchSend(page) {
  await page.evaluate(() => {
    window.__sendHeld = [];
    // Disabled Send with text in the box, still so after React has rendered
    // the keystroke (an input event fires before the button can update).
    const heldNow = () => {
      const input = [...document.querySelectorAll("textarea.lens-composer-input")].find(el => el.offsetParent);
      const button = [...document.querySelectorAll("button.lens-composer-send")].find(el => el.offsetParent);
      return input && button && input.value.trim() && button.disabled ? input.value : null;
    };
    const check = () => {
      const value = heldNow();
      if (value) setTimeout(() => { if (heldNow() === value) window.__sendHeld.push(value); }, 100);
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
    document.addEventListener("input", check, true);
  });
}
async function sendNow(page, text) {
  const input = composer(page);
  await input.tap();
  await input.fill(text);
  const button = page.locator(".lens-composer-send:visible");
  // No waiting for Send to come back: it must already be enabled.
  assert.equal(await button.isDisabled(), false, `Send was disabled with "${text}" typed`);
  await button.tap({ timeout: 1000 });
  for (let i = 0; i < 20 && await input.inputValue() !== ""; i++) await page.waitForTimeout(25);
  assert.equal(await input.inputValue(), "", `Composer kept "${text}" after Send`);
}
async function line6(browser) {
  const chain = await startChain(dist);
  const faults = [];
  try {
    const { page } = await openChat(browser, chain.relay.origin, { faults });
    await settledAt(page);
    await watchSend(page);
    chain.backend.hold(true);
    await sendNow(page, "Now A");
    for (let i = 0; i < 60 && chain.backend.heldCount() < 1; i++) await page.waitForTimeout(50);
    assert.equal(chain.backend.heldCount(), 1, "A never reached the desktop");
    // Cut the link while A waits for its reply; no reconnect can succeed yet.
    chain.relay.refuse(true);
    await page.waitForFunction(() => document.querySelector(".lens-connection")?.dataset.state !== "connected");
    await sendNow(page, "Now B");
    await sendNow(page, "Now C");
    await page.waitForTimeout(1500);
    // B and C wait on the phone, shown in the chat, not on the desktop yet.
    for (const text of ["Now B", "Now C"]) {
      assert(await rowCount(page, text) + await pendingCount(page, text) >= 1, `"${text}" not shown while queued`);
      assert(!chain.backend.transcript.some(r => r.text === text), `"${text}" reached the desktop while the link was down`);
    }
    chain.backend.hold(false);
    chain.relay.refuse(false);
    await settledAt(page);
    await rowsOnce(page, ["Now A", "Now B", "Now C"]);
    const a = await assertOnce(chain.backend, chain.relay, "Now A");
    const b = await assertOnce(chain.backend, chain.relay, "Now B");
    const c = await assertOnce(chain.backend, chain.relay, "Now C");
    const order = chain.backend.transcript.filter(r => /^Now [ABC]$/.test(r.text)).map(r => r.text);
    assert.deepEqual(order, ["Now A", "Now B", "Now C"], "Delivered out of order");
    // Each prompt's first arrival on the desktop is in order too (B never jumps A's resend).
    const firsts = [a, b, c].map(r => chain.backend.log.findIndex(e => e.clientMessageId === r.clientMessageId));
    assert(firsts.every((n, i) => n >= 0 && (i === 0 || n > firsts[i - 1])), "First arrivals out of order: " + firsts);
    for (const r of [b, c]) assert.equal(r.attempts, 1, "A queued send reached the desktop twice");
    const held = await page.evaluate(() => window.__sendHeld);
    assert.deepEqual(held, [], "Send became disabled with text typed: " + JSON.stringify(held));
    assert.equal((await session(page)).loads, 1);
    await noStickyError(page);
    await shot(page, "line6-send-never-held");
    assert.deepEqual(faults, []);
    return { a: a.attempts, b: b.attempts, c: c.attempts, order };
  } finally {
    await chain.close();
  }
}

const lines = { 1: line1, 2: line2, 3: line3, 4: line4, 5: line5, 6: line6 };
requireNamespace();
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
let failed = 0;
try {
  for (const [n, run] of Object.entries(lines)) {
    if (!only.has(Number(n))) continue;
    const started = Date.now();
    try {
      const evidence = await run(browser);
      results.push({ line: Number(n), verdict: "PASS", ms: Date.now() - started, evidence });
    } catch (error) {
      failed++;
      results.push({ line: Number(n), verdict: "FAIL", ms: Date.now() - started, error: String(error?.stack || error).slice(0, 1200) });
      await closePhones(shots ? join(shots, `line${n}-FAILED`) : undefined);
    }
    await closePhones();
    console.log(JSON.stringify(results.at(-1)));
  }
} finally {
  await browser.close();
}
console.log("Phone stability:", results.map(r => `line ${r.line} ${r.verdict}`).join(", "), `(${AGENT.name} chat)`);
if (failed) process.exitCode = 1;
