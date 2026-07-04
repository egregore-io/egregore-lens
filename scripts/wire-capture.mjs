// The egregore-lens WIRE capture pipeline (spec: internal/wire/README.md).
//
// Freezes the live app's screens into pure-HTML pages under internal/wire/:
// attaches over CDP to the DEDICATED wire Electron instance (:9223 — never the
// :9222 instance the hardening team live-drives), walks internal/wire/manifest.mjs,
// and per screen serializes the rendered DOM with its inline Vite styles, strips
// scripts, localizes url()/src resources into assets/, and normalizes volatile
// text so re-captures diff cleanly.
//
// Usage: node scripts/wire-capture.mjs [screen-id ...]
//   WIRE_CDP_PORT overrides the CDP port (default 9223).
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCREENS } from "../internal/wire/manifest.mjs";

const PORT = process.env.WIRE_CDP_PORT || "9223";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIRE = path.join(ROOT, "internal", "wire");
const SETTLE_MS = 900;

const only = process.argv.slice(2);
const wanted = only.length ? SCREENS.filter((s) => only.includes(s.id)) : SCREENS;
if (!wanted.length) {
  console.error(`no matching screens (known: ${SCREENS.map((s) => s.id).join(", ")})`);
  process.exit(2);
}

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const page = browser.contexts()[0]?.pages()[0];
if (!page) {
  console.error(`NO_PAGE on :${PORT} — is the wire Electron instance up?`);
  process.exit(2);
}

await mkdir(path.join(WIRE, "screens"), { recursive: true });
await mkdir(path.join(WIRE, "assets"), { recursive: true });

// -- freeze helpers ----------------------------------------------------------

/** Serialize the current DOM: inline styles ride along; scripts dropped. */
async function frozenHtml() {
  return page.evaluate(() => {
    const doc = document.documentElement.cloneNode(true);
    for (const el of doc.querySelectorAll("script, vite-error-overlay")) el.remove();
    // Freeze live form state into attributes so it survives serialization.
    const liveInputs = document.querySelectorAll("input, textarea");
    const cloneInputs = doc.querySelectorAll("input, textarea");
    liveInputs.forEach((live, i) => {
      const clone = cloneInputs[i];
      if (!clone) return;
      if (live.tagName === "TEXTAREA") clone.textContent = live.value;
      else clone.setAttribute("value", live.value);
    });
    return "<!doctype html>\n" + doc.outerHTML;
  });
}

/** Download url(...)/src resources into assets/, rewrite references. */
async function localizeResources(html) {
  const refs = new Set();
  const urlRe = /(?:url\(["']?|src=["'])(http:\/\/(?:localhost|\[::1\]|127\.0\.0\.1):1421\/[^"')\s]+)/g;
  for (const m of html.matchAll(urlRe)) refs.add(m[1]);
  for (const ref of refs) {
    try {
      const res = await fetch(ref);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const ext = path.extname(new URL(ref).pathname) || ".bin";
      const name = createHash("sha1").update(ref).digest("hex").slice(0, 12) + ext;
      await writeFile(path.join(WIRE, "assets", name), buf);
      html = html.replaceAll(ref, `../assets/${name}`);
    } catch {
      /* unreachable resource: leave the original URL in place */
    }
  }
  return html;
}

/** Normalize volatile text so re-captures diff cleanly. */
function normalize(html) {
  return html
    // relative timestamps: "47m", "3h", "2d" chips
    .replace(/>(\s*)\d+[smhd](\s*)</g, ">$1--$2<")
    // absolute dates like 6/23/2026
    .replace(/>\s*\d{1,2}\/\d{1,2}\/\d{4}\s*</g, ">--/--/----<")
    // uuid-ish ids in text/attrs
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "xxxx-id");
}

// -- nav ---------------------------------------------------------------------

async function runStep(step) {
  if (step.click) await page.getByText(step.click, { exact: true }).first().click({ timeout: 5000 });
  else if (step.aria)
    await page
      .locator(`[aria-label=${JSON.stringify(step.aria)}], [title=${JSON.stringify(step.aria)}]`)
      .first()
      .click({ timeout: 5000 });
  else if (step.css) await page.locator(step.css).first().click({ timeout: 5000 });
  else if (step.key) await page.keyboard.press(step.key);
  else if (step.wait) await page.waitForTimeout(step.wait);
}

// -- main loop ----------------------------------------------------------------

/** Full nav for a screen: inherited parent nav (from:) + its own steps. */
function resolveNav(screen, seen = new Set()) {
  if (!screen.from) return screen.nav;
  if (seen.has(screen.id)) throw new Error(`from-cycle at ${screen.id}`);
  seen.add(screen.id);
  const parent = SCREENS.find((s) => s.id === screen.from);
  if (!parent) throw new Error(`${screen.id}: unknown from: ${screen.from}`);
  return [...resolveNav(parent, seen), ...screen.nav];
}

const index = [];
let failed = 0;
for (const screen of wanted) {
  try {
    // Reset: dismiss any overlay/modal/dropdown left by the previous screen.
    // One unconditional Escape (dropdown menus live outside the modal band),
    // then drain the modal band.
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    // Extension surfaces swap the rail into "Back to chat" mode, hiding the
    // normal nav ("New chat" etc.) — leave it before navigating.
    await page.evaluate(() => {
      const back = [...document.querySelectorAll("button, [role=button], a")]
        .find((b) => (b.textContent || "").trim() === "Back to chat");
      if (back) back.click();
    });
    await page.waitForTimeout(400);
    for (let i = 0; i < 2 && (await page.locator("[data-band='modal'] > *").count()); i++) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    }
    // Docks/panels persist per session and survive Escape — close any open
    // tile-frame docks (Explorer, Shell, notes, …) so every screen starts from
    // a clean workbench and captures aren't order-dependent.
    for (let i = 0; i < 6; i++) {
      const close = page.locator(".lens-tile-frame-action-close:visible").first();
      if (!(await close.count())) break;
      try {
        await close.click({ timeout: 2000 });
        await page.waitForTimeout(300);
      } catch {
        break;
      }
    }
    for (const step of resolveNav(screen)) await runStep(step);
    if (screen.settle) {
      await page.locator(screen.settle).first().waitFor({ state: "visible", timeout: 8000 });
    }
    await page.waitForTimeout(SETTLE_MS);
    let html = await frozenHtml();
    html = await localizeResources(html);
    html = normalize(html);
    // Interactivity: the runtime navigates matched controls between screens.
    // The tiling engine bakes JS-computed pixel geometry into inline styles at
    // the capture viewport; frozen pages can't recompute it on resize. The
    // runtime stage-locks the page to this viewport and scales to fit.
    const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    html = html.replace(
      /<\/html>\s*$/,
      `<script>window.WIRE_CURRENT=${JSON.stringify(screen.id)};window.WIRE_GROUP=${JSON.stringify(screen.from ?? null)};window.WIRE_VIEWPORT=${JSON.stringify(vp)}</script>` +
        `<script src="../wire-links.js"></script><script src="../wire-runtime.js"></script></html>`,
    );
    await writeFile(path.join(WIRE, "screens", `${screen.id}.html`), html);
    index.push({ id: screen.id, title: screen.title });
    console.log(`captured ${screen.id} (${(html.length / 1024).toFixed(0)}kB)`);
  } catch (err) {
    failed++;
    console.error(`FAILED ${screen.id}: ${err?.message ?? err}`);
  }
}

// screens.json drives the viewer; merge so partial runs don't drop screens.
if (index.length) {
  let existing = [];
  try {
    const { readFile } = await import("node:fs/promises");
    existing = JSON.parse(await readFile(path.join(WIRE, "screens.json"), "utf8"));
  } catch {
    /* first run */
  }
  const merged = [...existing.filter((e) => !index.some((n) => n.id === e.id)), ...index];
  const order = SCREENS.map((s) => s.id);
  merged.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  await writeFile(path.join(WIRE, "screens.json"), JSON.stringify(merged, null, 2) + "\n");
  // screens.js lets the viewer work from file:// (fetch of local JSON is blocked).
  await writeFile(
    path.join(WIRE, "screens.js"),
    `window.WIRE_SCREENS = ${JSON.stringify(merged, null, 2)};\n`,
  );
}

// wire-links.js: trigger → screen map for the runtime, derived from each
// screen's final click/aria nav step. `from` scopes a trigger to its parent
// screen + siblings (tab names only act inside their surface); `toggles` wires
// a screen's own trigger, clicked again, back to the base screen (panel
// close). Always regenerated over the FULL manifest so partial captures don't
// shrink the click-map.
const links = SCREENS.flatMap((s) => {
  const last = [...s.nav].reverse().find((st) => st.click || st.aria);
  if (!last) return [];
  const match = last.click || last.aria;
  const out = [{ match, screen: s.id, ...(s.from ? { from: s.from } : {}) }];
  if (s.toggles) {
    out.push({ match, screen: s.toggles, from: s.id });
    // Open-state buttons usually relabel Open→Close/Hide; wire those too.
    if (/^(Open|Show) /.test(match)) {
      for (const verb of ["Close", "Hide"])
        out.push({ match: match.replace(/^(Open|Show) /, `${verb} `), screen: s.toggles, from: s.id });
    }
  }
  return out;
});
await writeFile(
  path.join(WIRE, "wire-links.js"),
  `window.WIRE_LINKS = ${JSON.stringify(links, null, 2)};\n`,
);

console.log(`\n${index.length} captured, ${failed} failed → internal/wire/screens/`);
// Never browser.close() — leaves the wire instance up for repeated runs.
process.exit(failed ? 1 : 0);
