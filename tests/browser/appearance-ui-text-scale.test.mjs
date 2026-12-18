// T-1718: UI text across Design Runs, Slides editor controls, File Review,
// Team, Usage, peeks, and Phone Agent Switcher follows Lens Appearance UI size
// (14, 17, 24) while preserving document canvas scale and phone form minimums.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const STYLES = [
  'src/ui/design/foundations/tokens.css',
  'src/ui/design/foundations/typography.css',
  'src/ui/features/mockups/designRun/designRun.css',
  'src/ui/features/mockups/elementEdit/elementEdit.css',
  'plugins/lens.slides/ui/SlidesEditor.css',
  'src/ui/features/explorer/review/ReviewLayer.css',
  'src/ui/features/explorer/review/ReviewPages.css',
  'src/ui/extensions/projects-dashboard/team/team.css',
  'src/ui/extensions/projects-dashboard/usage/usage.css',
  'src/ui/extensions/projects-dashboard/usage/UsageQuickViewOverlay.css',
  'src/ui/extensions/projects-dashboard/usage/UsageStripEditor.css',
  'src/ui/features/analytics/analytics.css',
  'src/ui/features/references/chips/chips.css',
  'plugins/lens.nexus/ui/components/phoneAgentSwitcher.css',
];

const FIXTURE = `
  <div class="dr">
    <h1>Design Run</h1>
    <button type="button" class="dr-btn">Approve</button>
  </div>
  <div class="ee-insp">
    <h2>Inspector</h2>
    <div class="ee-pbody"><input class="ee-input" value="phone input"></div>
  </div>
  <div class="sl-root">
    <button type="button" class="sl-tb-btn">Export</button>
    <div class="sl-thumb-heading">Slide Thumb Art</div>
    <div class="sl-fallback-title">Slide Canvas Title</div>
  </div>
  <div class="review-layer">
    <div class="review-layer-root">Review</div>
    <span class="review-page-thumb">1</span>
  </div>
  <div class="lens-team" style="width: 1200px">
    <nav class="tm-crumbs"><b>Team</b></nav>
    <p class="tm-caption">Members</p>
  </div>
  <div class="usage-page-hero">
    <h1>Usage</h1>
    <p>Summary</p>
  </div>
  <div class="lens-hovercard-content lens-peek" data-peek="ticket">
    <span class="lens-peek-kicker">Ticket</span>
    <span class="lens-peek-title">Follow appearance</span>
    <span class="lens-peek-keys"><i>K</i></span>
  </div>
  <div class="lens-phone-sheet">
    <div class="lens-discussion-reply"><input value="reply"></div>
    <div class="lens-agent-switcher">
      <div class="lens-agent-switcher-search"><input value="search"></div>
      <div class="lens-agent-switcher-name">vector</div>
      <div class="lens-agent-switcher-line">online</div>
    </div>
  </div>
`;

const SCALING_SELECTORS = [
  '.dr h1',
  '.dr-btn',
  '.ee-insp h2',
  '.sl-tb-btn',
  '.review-layer',
  '.review-page-thumb',
  '.lens-team',
  '.lens-team .tm-crumbs',
  '.usage-page-hero h1',
  '.usage-page-hero p',
  '.lens-peek-kicker',
  '.lens-peek-keys i',
  '.lens-agent-switcher-name',
  '.lens-agent-switcher-line',
];

const browser = await chromium.launch({ headless: true });
try {
  await test('UI text scales strictly across 14, 17, and 24 UI sizes while preserving canvas scale and phone minimums', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    for (const path of STYLES) await page.addStyleTag({ path });
    await page.evaluate((html) => {
      document.documentElement.setAttribute('data-lens-phone', 'true');
      document.body.innerHTML = html;
    }, FIXTURE);

    const readSizes = async (uiPx) => {
      await page.evaluate((px) => {
        document.documentElement.style.setProperty('--lens-font-ui-size', `${px}px`);
      }, uiPx);
      return page.evaluate((selectors) => {
        const measure = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize);
        const scaled = Object.fromEntries(selectors.map((sel) => [sel, measure(sel)]));
        return {
          scaled,
          slideThumbArt: measure('.sl-thumb-heading'),
          slideCanvasTitle: measure('.sl-fallback-title'),
          phoneSwitcherSearch: measure('.lens-agent-switcher-search input'),
          phoneReplyInput: measure('.lens-phone-sheet .lens-discussion-reply input'),
          phoneElementEditInput: measure('.ee-pbody .ee-input'),
        };
      }, SCALING_SELECTORS);
    };

    const at14 = await readSizes(14);
    const at17 = await readSizes(17);
    const at24 = await readSizes(24);

    for (const sel of SCALING_SELECTORS) {
      assert.ok(
        at14.scaled[sel] < at17.scaled[sel],
        `${sel}: expected 14px UI (${at14.scaled[sel]}) < 17px UI (${at17.scaled[sel]})`,
      );
      assert.ok(
        at17.scaled[sel] < at24.scaled[sel],
        `${sel}: expected 17px UI (${at17.scaled[sel]}) < 24px UI (${at24.scaled[sel]})`,
      );
    }

    // Document canvas miniature/fallback text stays independent of Appearance UI size
    assert.equal(at14.slideThumbArt, 8.5);
    assert.equal(at17.slideThumbArt, 8.5);
    assert.equal(at24.slideThumbArt, 8.5);
    assert.equal(at14.slideCanvasTitle, at17.slideCanvasTitle);
    assert.equal(at17.slideCanvasTitle, at24.slideCanvasTitle);

    // Phone form inputs never shrink below their mobile anti-zoom minimums at 14px UI,
    // and still scale up at 24px UI
    assert.ok(at14.phoneSwitcherSearch >= 16, `switcher search min at 14: ${at14.phoneSwitcherSearch}`);
    assert.ok(at24.phoneSwitcherSearch > at17.phoneSwitcherSearch, 'switcher search grows at 24');
    assert.ok(at14.phoneReplyInput >= 15, `phone reply min at 14: ${at14.phoneReplyInput}`);
    assert.ok(at24.phoneReplyInput > at17.phoneReplyInput, 'phone reply grows at 24');
    assert.ok(at14.phoneElementEditInput >= 16, `phone elementEdit input min at 14: ${at14.phoneElementEditInput}`);
    assert.ok(at24.phoneElementEditInput > at17.phoneElementEditInput, 'phone elementEdit input grows at 24');

    await page.close();
  });
} finally {
  await browser.close();
}
