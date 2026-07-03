import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];

async function capture(label) {
  const m = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const scrollables = [...document.querySelectorAll("*")].filter(
      (el) => el.scrollHeight > el.clientHeight + 4 &&
        ["auto", "scroll"].includes(getComputedStyle(el).overflowY),
    ).map((el) => el.className?.toString?.().slice(0, 60));
    return {
      surfaceKind: q("[data-surface-kind]")?.getAttribute("data-surface-kind"),
      panelHeader: q(".lens-chat-panel-header")?.innerText?.slice(0, 40) ?? null,
      composerChips: [...document.querySelectorAll(".lens-composer-chrome .lens-composer-chip")].map(c => c.textContent?.trim()?.slice(0, 26)).filter(Boolean),
      statusBar: !!q(".lens-chat-shell-status-cluster"),
      occlusionTop: q(".lens-chat-shell-occlusion-top")?.style?.height ?? null,
      bubbles: document.querySelectorAll(".lens-chat-turn-assistant").length,
      flowRows: document.querySelectorAll('[data-testid="channel-message"]').length,
      scrollables: scrollables.slice(0, 5),
    };
  });
  console.log("=== " + label + " ===");
  console.log(JSON.stringify(m, null, 1));
  await page.screenshot({ path: `docs/ui-screenshots/audit-${label}.png` });
}

// open a REAL session from the Sessions list (bottom of rail)
const sessionRow = page.locator(".lens-rail-session-row, [class*='session-row']").first();
try {
  await sessionRow.click({ force: true, timeout: 5000 });
} catch {
  await page.locator("text=opencode ·").first().click({ force: true, timeout: 5000 });
}
await page.waitForTimeout(4500);
await capture("true-regular-session");

// back to the nexus agent lane
await page.locator(".nx-sess-open").first().click({ force: true });
await page.waitForTimeout(4000);
await capture("nexus-lane-2");
process.exit(0);
