// Chromium ellipsizes even a 1/64 px shortfall. Exercise the rendered chips
// at chat and compact board text sizes, including constrained line widths.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  resolve: { alias: { "@": resolve("src"), "@lens/plugin": resolve("src/plugin/index.ts") } },
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true },
});
const browser = await chromium.launch();
try {
  const { ReferenceChip } = await server.ssrLoadModule("/src/ui/features/references/chips/ReferenceChip.tsx");
  const css = await readFile("src/ui/features/references/chips/chips.css", "utf8");
  const page = await browser.newPage();
  const cases = [
    ["agent", "Von"], ["channel", "ops"], ["ticket", "T-123"], ["file", "main.ts"],
    ["agent", "界".repeat(15)], ["channel", "界".repeat(24)], ["agent", "𠮷".repeat(15)], ["file", "界".repeat(15) + ".ts"],
    ["file", "𠮷".repeat(15) + ".ts"], ["file", "e\u0301".repeat(15) + ".ts"],
    ["agent", "a-very-long-agent-name-that-will-never-fit-into-a-small-chip"],
  ];
  const chips = cases.map(([kind, label]) => renderToStaticMarkup(createElement(ReferenceChip, {
    kind, label, written: label, mark: "•",
  }))).join(" ");
  await page.setContent(`<style>*{box-sizing:border-box}main{font-family:Arial}${css}</style><main>${chips}</main>`);
  const fileNames = await page.locator('[data-chip="file"]').evaluateAll(chips =>
    chips.map(chip => ({
      text: chip.querySelector(".lens-refchip-written").textContent,
      head: chip.querySelector(".lens-refchip-head").dataset.label,
      tail: chip.querySelector(".lens-refchip-tail").dataset.label,
    })),
  );
  const segmenter = new Intl.Segmenter();
  for (const { text, head, tail } of fileNames) {
    assert.equal(head + tail, text);
    const cut = head.length;
    assert.ok(cut === text.length || [...segmenter.segment(text)].some(({ index }) => index === cut),
      `Filename fragment splits a grapheme in ${text} at offset ${cut}`);
  }
  for (const size of [12, 15]) {
    for (const width of [800, 320, 78]) {
      const measurements = await page.evaluate(({ width, size }) => {
        const main = document.querySelector("main");
        main.style.width = width + "px";
        main.style.fontSize = size + "px";
        return Array.from(main.querySelectorAll("[data-chip]"), chip => {
          const label = chip.querySelector(".lens-refchip-label");
          const actual = label.getBoundingClientRect().width;
          const bounds = chip.getBoundingClientRect();
          const emptyEnd = bounds.right - label.getBoundingClientRect().right;
          label.style.maxWidth = "none";
          label.style.width = "max-content";
          const natural = label.getBoundingClientRect().width;
          chip.style.maxWidth = "none";
          chip.style.width = "max-content";
          const naturalChipWidth = chip.getBoundingClientRect().width;
          chip.style.removeProperty("max-width");
          chip.style.removeProperty("width");
          label.style.removeProperty("max-width");
          label.style.removeProperty("width");
          return { actual, natural, naturalChipWidth, chipWidth: bounds.width, emptyEnd };
        });
      }, { width, size });
      for (const [index, result] of measurements.entries()) {
        const [, name] = cases[index];
        assert.ok(result.chipWidth <= width, `${name} overflows a ${width}px line`);
        assert.ok(result.emptyEnd < 9, `${name} leaves an oversized empty end`);
        if (index === cases.length - 1 || result.naturalChipWidth > width) {
          assert.ok(result.actual < result.natural, "long labels should ellipsize");
        } else {
          assert.equal(result.actual, result.natural, `${name} is truncated at ${size}px text in ${width}px`);
        }
      }
    }
  }
  console.log("Reference chip labels passed at 12px and 15px in 800px, 320px and 78px lines.");
} finally {
  await browser.close();
  await server.close();
}
