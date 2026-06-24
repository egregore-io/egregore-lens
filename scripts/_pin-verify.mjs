import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto("http://[::1]:1421", { waitUntil: "domcontentloaded", timeout: 15000 });
await page.waitForTimeout(1500);
await page.evaluate(() => {
  localStorage.clear();
  localStorage.setItem(
    "lens.pinned-extensions",
    JSON.stringify(["extension:lens.action-board:action-board"]),
  );
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);

const row = page.getByRole("button", { name: /Action Board/ }).first();
const measure = async (label) => {
  const m = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) =>
      /Action Board/.test(b.textContent || ""),
    );
    if (!btn) return { err: "no row" };
    const pin = btn.querySelector(".lens-rail-row-action");
    const labelSpan = btn.querySelector("span.u-truncate, span.u-min-w-0");
    const rb = btn.getBoundingClientRect();
    const pb = pin?.getBoundingClientRect();
    return {
      pinOpacity: pin ? getComputedStyle(pin).opacity : "no-pin",
      pinGapToRowRight: pb ? Math.round(rb.right - pb.right) : null,
      labelFlexGrow: labelSpan ? getComputedStyle(labelSpan).flexGrow : "no-label",
      labelLeft: labelSpan ? Math.round(labelSpan.getBoundingClientRect().left - rb.left) : null,
    };
  });
  console.log(label + ": " + JSON.stringify(m));
};

await measure("DEFAULT (not hovered)");
await row.hover();
await page.waitForTimeout(400);
await measure("HOVERED");
await page.screenshot({ path: "docs/ui-screenshots/rail-pin-hover.png" });
console.log("shot: docs/ui-screenshots/rail-pin-hover.png");
await browser.close();
