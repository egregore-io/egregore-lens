// T-1725: Nexus auto-approve and auto-continue switches have a single styling
// owner in nexus.css (no duplicate rules in mobile.css) and hold clean shared
// control geometry across narrow phone widths and all UI scales (14/17/24).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const STYLES = [
  'src/ui/design/foundations/tokens.css',
  'src/ui/design/foundations/typography.css',
  'src/app/mobile.css',
  'plugins/lens.nexus/ui/nexus.css',
];

const FIXTURE = `
  <div class="lens-agent-settings" style="width: 100%; box-sizing: border-box;">
    <div class="nx-auto-approve-setting" data-testid="auto-approve">
      <label class="nx-auto-approve-label">
        <span class="nx-agent-setting-text">Auto-approve permission requests</span>
        <input type="checkbox" role="switch" id="sw-approve">
      </label>
    </div>
    <div class="nx-auto-approve-setting" data-testid="auto-continue">
      <label class="nx-auto-approve-label">
        <span class="nx-agent-setting-text">Auto-continue on API error</span>
        <input type="checkbox" role="switch" id="sw-continue" checked>
      </label>
    </div>
  </div>
  <span id="ref-good" style="background: var(--lens-good); color: var(--lens-text-on-accent)"></span>
`;

test('src/app/mobile.css contains no duplicate Nexus switch rules', () => {
  const mobileCss = readFileSync('src/app/mobile.css', 'utf8');
  assert.doesNotMatch(mobileCss, /nx-auto-approve/);
});

const browser = await chromium.launch({ headless: true });
try {
  for (const mode of [
    { name: 'phone-320', phone: true, width: 320, expectedW: 42, expectedH: 24, expectedKnob: 18, expectedMinRowH: 48 },
    { name: 'phone-390', phone: true, width: 390, expectedW: 42, expectedH: 24, expectedKnob: 18, expectedMinRowH: 48 },
    { name: 'desktop-360', phone: false, width: 360, expectedW: 34, expectedH: 20, expectedKnob: 14, expectedMinRowH: 32 },
  ]) {
    await test(`${mode.name}: auto-approve & auto-continue switches stay aligned across 14, 17, and 24 UI scales`, async () => {
      const page = await browser.newPage({ viewport: { width: mode.width, height: 700 } });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const path of STYLES) await page.addStyleTag({ path });
      await page.evaluate(({ phone, html }) => {
        if (phone) {
          document.documentElement.setAttribute('data-lens-phone', 'true');
        } else {
          document.documentElement.removeAttribute('data-lens-phone');
        }
        document.body.style.margin = '0';
        document.body.innerHTML = html;
      }, { phone: mode.phone, html: FIXTURE });

      const textSizes = [];
      for (const uiPx of [14, 17, 24]) {
        await page.evaluate((px) => {
          document.documentElement.style.setProperty('--lens-font-ui-size', `${px}px`);
        }, uiPx);

        const metrics = await page.evaluate(() => {
          const good = getComputedStyle(document.querySelector('#ref-good')).backgroundColor;
          const onAccent = getComputedStyle(document.querySelector('#ref-good')).color;
          const container = document.querySelector('.lens-agent-settings');
          const rows = [...document.querySelectorAll('.nx-auto-approve-label')].map((row) => {
            const text = row.querySelector('.nx-agent-setting-text');
            const input = row.querySelector('input[role="switch"]');
            const rRect = row.getBoundingClientRect();
            const tRect = text.getBoundingClientRect();
            const iRect = input.getBoundingClientRect();
            const iStyle = getComputedStyle(input);
            const knobStyle = getComputedStyle(input, '::before');
            return {
              id: input.id,
              checked: input.checked,
              rowHeight: rRect.height,
              rowRight: rRect.right,
              textSize: parseFloat(getComputedStyle(text).fontSize),
              textRight: tRect.right,
              inputLeft: iRect.left,
              inputRight: iRect.right,
              inputWidth: iRect.width,
              inputHeight: iRect.height,
              inputBg: iStyle.backgroundColor,
              inputColor: iStyle.color,
              knobWidth: parseFloat(knobStyle.width),
              knobHeight: parseFloat(knobStyle.height),
              knobTransform: knobStyle.transform,
            };
          });
          return {
            good,
            onAccent,
            overflowX: container.scrollWidth > container.clientWidth + 1,
            rows,
          };
        });

        assert.equal(metrics.overflowX, false, `${mode.name} @${uiPx}px must not overflow horizontally`);
        assert.equal(metrics.rows.length, 2);
        textSizes.push(metrics.rows[0].textSize);

        // Both switches share identical control dimensions and stay right of their labels without overlapping
        for (const r of metrics.rows) {
          assert.equal(Math.round(r.inputWidth), mode.expectedW, `${r.id} width @${uiPx}`);
          assert.equal(Math.round(r.inputHeight), mode.expectedH, `${r.id} height @${uiPx}`);
          assert.equal(Math.round(r.knobWidth), mode.expectedKnob, `${r.id} knob width @${uiPx}`);
          assert.equal(Math.round(r.knobHeight), mode.expectedKnob, `${r.id} knob height @${uiPx}`);
          assert.ok(r.rowHeight >= mode.expectedMinRowH - 0.5, `${r.id} row height @${uiPx}: ${r.rowHeight}`);
          assert.ok(r.textRight <= r.inputLeft + 0.5, `${r.id} label must not overlap switch @${uiPx}`);
          assert.ok(r.inputRight <= r.rowRight + 0.5, `${r.id} switch must stay inside row @${uiPx}`);
        }
        // Checked switch uses semantic --lens-good + --lens-text-on-accent and translates knob cleanly
        const checkedRow = metrics.rows[1];
        assert.equal(checkedRow.inputBg, metrics.good, `checked bg @${uiPx}`);
        assert.equal(checkedRow.inputColor, metrics.onAccent, `checked knob ink @${uiPx}`);
        const expectedShift = mode.expectedW - mode.expectedH;
        assert.equal(checkedRow.knobTransform, `matrix(1, 0, 0, 1, ${expectedShift}, 0)`, `checked knob shift @${uiPx}`);
      }

      // Label text scales across 14 < 17 < 24 UI sizes
      assert.ok(textSizes[0] < textSizes[1], `${mode.name} label scales 14 -> 17 (${textSizes})`);
      assert.ok(textSizes[1] < textSizes[2], `${mode.name} label scales 17 -> 24 (${textSizes})`);

      await page.close();
    });
  }
} finally {
  await browser.close();
}
