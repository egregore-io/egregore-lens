// T-1719: Nexus selection and dialog controls must follow the active Lens
// accent and surface tokens across dark, light, and non-blue palettes while
// preserving intentional provider marks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const STYLES = [
  'src/app/layer-order.css',
  'src/ui/design/foundations/tokens.css',
  'src/app/styles/projects.css',
  'src/ui/design/patterns/patterns.css',
  'plugins/lens.nexus/ui/nexus.css',
];

const FIXTURE = `
  <body style="color: var(--lens-text-primary); background: var(--lens-bg-primary)">
    <div class="nx-modal-panel lens-modal-panel">
      <div class="nx-newagent-chips">
        <button type="button" class="nx-newagent-chip" data-on="true">Claude</button>
      </div>
      <div class="nx-newagent-modes">
        <button type="button" class="nx-newagent-mode" data-on="true">Interactive</button>
      </div>
      <div class="nx-newagent-channels">
        <button type="button" class="nx-newagent-channel" data-on="true">
          <span class="nx-newagent-checkbox"></span>
          <span>general</span>
        </button>
      </div>
      <div class="nx-people-list">
        <button type="button" class="nx-person-row" data-on="true">
          <span class="nx-person-check"></span>
          <span class="nx-person-name">vector</span>
        </button>
      </div>
      <div class="nx-seg">
        <button type="button" data-on="true">Active</button>
      </div>
      <button type="button" class="nx-chan-row" data-active="true">general</button>
      <div class="nx-modal-actions">
        <button type="submit" class="nx-btn nx-btn-primary">Create</button>
        <button type="button" class="nx-hc-btn nx-hc-btn-primary">Continue</button>
      </div>
    </div>
    <span class="nx-badge nx-badge-claude">Claude</span>
    <span class="nx-badge nx-badge-codex">Codex</span>
    <span class="nx-badge nx-badge-hermes">Hermes</span>
    <span id="ref-accent" style="color: var(--lens-accent); background: var(--lens-accent-hover)"></span>
    <span id="ref-on-accent" style="color: var(--lens-text-on-accent)"></span>
    <span id="ref-chip-bg" style="background: color-mix(in srgb, var(--lens-accent) 16%, transparent)"></span>
    <span id="ref-mode-bg" style="background: color-mix(in srgb, var(--lens-accent) 12%, transparent)"></span>
    <span id="ref-raised" style="background: var(--lens-surface-raised)"></span>
    <span id="ref-row-selected" style="background: var(--lens-row-selected)"></span>
  </body>`;

const PALETTES = [
  { name: 'dark-default', theme: 'dark', accent: null, accentHover: null },
  { name: 'light-default', theme: 'light', accent: null, accentHover: null },
  { name: 'dark-emerald', theme: 'dark', accent: '#16a34a', accentHover: '#22c55e' },
  { name: 'light-amber', theme: 'light', accent: '#d97706', accentHover: '#b45309' },
];

const HARDCODED_PURPLE = 'rgb(124, 109, 242)';

const browser = await chromium.launch({ headless: true });
try {
  for (const palette of PALETTES) {
    await test(`${palette.name}: Nexus selection and dialog controls follow Lens accent and surfaces`, async () => {
      const page = await browser.newPage();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const path of STYLES) await page.addStyleTag({ path });
      await page.evaluate(({ theme, accent, accentHover, fixture }) => {
        if (theme === 'light') {
          document.documentElement.setAttribute('data-theme', 'light');
        } else {
          document.documentElement.removeAttribute('data-theme');
        }
        if (accent) {
          document.documentElement.style.setProperty('--lens-accent', accent);
        }
        if (accentHover) {
          document.documentElement.style.setProperty('--lens-accent-hover', accentHover);
        }
        document.body.innerHTML = fixture;
      }, { ...palette, fixture: FIXTURE });

      const style = (sel, prop) => page.$eval(sel, (el, p) => getComputedStyle(el)[p], prop);
      const accent = await style('#ref-accent', 'color');
      const accentHover = await style('#ref-accent', 'backgroundColor');
      const onAccent = await style('#ref-on-accent', 'color');
      const chipBg = await style('#ref-chip-bg', 'backgroundColor');
      const modeBg = await style('#ref-mode-bg', 'backgroundColor');
      const raised = await style('#ref-raised', 'backgroundColor');
      const rowSelected = await style('#ref-row-selected', 'backgroundColor');

      // New Agent selection controls follow --lens-accent (never hardcoded #7c6df2)
      assert.equal(await style('.nx-newagent-chip[data-on="true"]', 'borderTopColor'), accent);
      assert.notEqual(await style('.nx-newagent-chip[data-on="true"]', 'borderTopColor'), HARDCODED_PURPLE);
      assert.equal(await style('.nx-newagent-chip[data-on="true"]', 'backgroundColor'), chipBg);

      assert.equal(await style('.nx-newagent-mode[data-on="true"]', 'borderTopColor'), accent);
      assert.equal(await style('.nx-newagent-mode[data-on="true"]', 'backgroundColor'), modeBg);

      assert.equal(await style('.nx-newagent-channel[data-on="true"] .nx-newagent-checkbox', 'backgroundColor'), accent);
      assert.equal(await style('.nx-newagent-channel[data-on="true"] .nx-newagent-checkbox', 'borderTopColor'), accent);

      // Channel modal person check follows --lens-accent + --lens-text-on-accent
      assert.equal(await style('.nx-person-row[data-on="true"] .nx-person-check', 'backgroundColor'), accent);
      assert.equal(await style('.nx-person-row[data-on="true"] .nx-person-check', 'borderTopColor'), accent);
      const checkAfterBorder = await page.$eval(
        '.nx-person-row[data-on="true"] .nx-person-check',
        (el) => getComputedStyle(el, '::after').borderRightColor,
      );
      assert.equal(checkAfterBorder, onAccent);

      // Dialog primary buttons follow --lens-accent / --lens-accent-hover / --lens-text-on-accent
      for (const btn of ['.nx-modal-panel button.nx-btn.nx-btn-primary', '.nx-modal-panel button.nx-hc-btn-primary']) {
        assert.equal(await style(btn, 'backgroundColor'), accent, `${btn} resting bg`);
        assert.equal(await style(btn, 'color'), onAccent, `${btn} text`);
        await page.hover(btn);
        assert.equal(await style(btn, 'backgroundColor'), accentHover, `${btn} hover bg`);
      }

      // Active segment & channel row follow surface tokens (not undefined or dark-only white alpha)
      assert.equal(await style('.nx-seg button[data-on="true"]', 'backgroundColor'), raised);
      assert.equal(await style('.nx-chan-row[data-active="true"]', 'backgroundColor'), rowSelected);

      // Intentional provider marks stay distinct from the Lens accent
      assert.equal(await style('.nx-badge-claude', 'color'), 'rgb(232, 146, 111)');
      assert.equal(await style('.nx-badge-codex', 'color'), 'rgb(52, 199, 159)');
      assert.equal(await style('.nx-badge-hermes', 'color'), 'rgb(183, 157, 248)');

      await page.close();
    });
  }
} finally {
  await browser.close();
}
