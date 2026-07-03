import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4500);

async function capture(label) {
  const m = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const history = q(".lens-chat-shell-history");
    const scrollable = history ? history.scrollHeight > history.clientHeight : null;
    return {
      titlebar: q(".lens-header-pill-group, .lens-app-titlebar")?.innerText?.slice(0, 40) ?? null,
      titleChip: document.title,
      appHeaderText: q("header")?.innerText?.slice(0, 60) ?? null,
      shellRoot: !!q(".lens-chat-shell-root"),
      panelHeader: q(".lens-chat-panel-header")?.innerText?.slice(0, 60) ?? null,
      nxHeader: !!q(".nx-thread-header"),
      composerChips: [...document.querySelectorAll(".lens-composer-chrome .lens-composer-chip, .lens-composer-chrome .lens-composer-control")].map(c => c.textContent?.trim()?.slice(0, 30)).filter(Boolean),
      customChip: q(".lens-composer-custom-chip")?.textContent ?? null,
      statusBar: !!q(".lens-chat-shell-status-cluster"),
      scopeBar: !!q('[class*="scope-bar"], [class*="ProjectScope"], [class*="scope"]'),
      historyScrollable: scrollable,
      occlusionTop: q(".lens-chat-shell-occlusion-top")?.style?.height ?? null,
      bubbles: document.querySelectorAll(".lens-chat-turn-assistant").length,
      flowRows: document.querySelectorAll('[data-testid="channel-message"]').length,
    };
  });
  console.log("=== " + label + " ===");
  console.log(JSON.stringify(m, null, 1));
  await page.screenshot({ path: `docs/ui-screenshots/audit-${label}.png` });
}

// A. regular session chat: open an existing session from the rail sessions list
await page.getByText("New session", { exact: false }).first().click({ force: true });
await page.waitForTimeout(4000);
await capture("regular-session");

// B. nexus agent session lane: click an agent row in the inline rail
const agent = page.locator(".nx-sess-open").first();
await agent.click({ force: true });
await page.waitForTimeout(4500);
await capture("nexus-session-lane");
process.exit(0);
