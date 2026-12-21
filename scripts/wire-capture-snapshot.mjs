// Capture Wire revision 2 screenshots by asking the running app for its own registries.
//
// Usage:
//   node scripts/wire-capture-snapshot.mjs [baseUrl]
//
// Default baseUrl: http://127.0.0.1:1421/?wire=1
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "docs", "ui-screenshots", "wire", "revised");
const DEFAULT_URL = "http://127.0.0.1:1421/?wire=1";
const baseUrl = process.argv[2] ?? process.env.LENS_WIRE_URL ?? DEFAULT_URL;

function withWireParam(url) {
  const parsed = new URL(url);
  parsed.searchParams.set("wire", "1");
  return parsed.toString();
}

function safeName(input) {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90) || "view";
}

await mkdir(OUT_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(withWireParam(baseUrl), { waitUntil: "networkidle" });
await page.waitForFunction(() => Boolean(window.__lensWire?.snapshot), {
  timeout: 15_000,
});

const refs = await page.evaluate(() => {
  const hook = window.__lensWire;
  if (!hook) throw new Error("window.__lensWire missing");
  const snapshot = hook.snapshot;
  if (!snapshot) throw new Error("wire snapshot missing");

  const views = [];
  for (const { extension, surface } of hook.listExtensionSurfaces()) {
    if (extension.id !== "lens.nexus") continue;
    const restorable = surface.restorableParams ?? [];
    const isConversation =
      restorable.includes("mode") && restorable.includes("target");
    if (isConversation) {
      for (const thread of snapshot.threads ?? []) {
        views.push({
          label: `thread-${thread.name}`,
          ref: {
            kind: "extension-surface",
            extensionId: extension.id,
            extensionSurfaceId: surface.id,
            params: { mode: "thread", target: thread.name },
            title: `# ${thread.name}`,
          },
        });
      }
      for (const target of Object.keys(snapshot.sessions ?? {})) {
        views.push({
          label: `session-${target}`,
          ref: {
            kind: "extension-surface",
            extensionId: extension.id,
            extensionSurfaceId: surface.id,
            params: { mode: "session", target },
            title: target,
          },
        });
      }
      continue;
    }
    if (surface.listed !== false && surface.preferredSlot === "main") {
      views.push({
        label: `${extension.id}-${surface.id}`,
        ref: {
          kind: "extension-surface",
          extensionId: extension.id,
          extensionSurfaceId: surface.id,
          params: {},
          title: surface.label,
        },
      });
    }
  }
  return views;
});

for (const { label, ref } of refs) {
  await page.evaluate((nextRef) => {
    window.__lensWire?.navigation.to(nextRef);
  }, ref);
  await page.waitForTimeout(700);
  const out = path.join(OUT_DIR, `${safeName(label)}.png`);
  await page.screenshot({ path: out, fullPage: false });
  console.log(out);
}

await browser.close();
console.log(`captured ${refs.length} wire views`);
