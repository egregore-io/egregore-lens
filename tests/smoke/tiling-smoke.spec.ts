import { test, expect, type Page } from "@playwright/test";

// Browser smoke matrix (08-validation-matrix.md).
const WIDTHS = [1440, 1280, 1024, 768];

async function openHarness(page: Page, width: number) {
  await page.addInitScript(() => {
    try {
      window.localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/?tiling-smoke=1");
  await expect(page.locator(".lens-tiling-smoke")).toBeVisible();
}

const main = (page: Page) => page.locator('[data-region="main"]');
const right = (page: Page) => page.locator('[data-region="right"]');
const frames = (scope: ReturnType<typeof main>) =>
  scope.locator(".lens-tile-frame");

for (const width of WIDTHS) {
  test(`tiling smoke @ ${width}px`, async ({ page }) => {
    await openHarness(page, width);

    // default layout
    await expect(frames(main(page))).toHaveCount(1);
    await expect(page.locator('[data-region="right"]')).toHaveCount(0);
    await expect(page.locator(".lens-tiled-dock")).toHaveCount(0);

    // split main right -> two tiles + a handle
    await main(page).locator(".lens-tile-frame").first().hover();
    await main(page).getByRole("button", { name: "Split right" }).first().click();
    await expect(frames(main(page))).toHaveCount(2);
    await expect(main(page).locator(".lens-tile-split-handle")).toHaveCount(1);

    // resize the main split: drag the handle, expect the panes to change
    const handle = main(page).locator(".lens-tile-split-handle").first();
    const firstPane = main(page).locator(".lens-tile-pane").first();
    const before = (await firstPane.boundingBox())!;
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x - 160, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    const after = (await firstPane.boundingBox())!;
    expect(Math.abs(after.width - before.width)).toBeGreaterThan(20);

    // close the secondary main tile -> sibling fills
    await main(page).locator(".lens-tile-frame").last().hover();
    await main(page).getByRole("button", { name: /^Close / }).first().click();
    await expect(frames(main(page))).toHaveCount(1);

    // open right explicitly -> tabbed Explorer/Context visible as one tile
    await page.getByRole("button", { name: "Restore right region" }).click();
    await expect(frames(right(page))).toHaveCount(1);
    await expect(right(page).locator(".lens-tile-split-handle")).toHaveCount(0);
    await expect(
      right(page).getByRole("button", { name: /Open .* in new window/ }),
    ).toBeAttached();

    // close right region tab-by-tab -> region closes, main fills width
    await right(page).locator(".lens-tile-frame").last().hover();
    await right(page).getByRole("button", { name: /^Close / }).first().click();
    await expect(frames(right(page))).toHaveCount(1);
    await right(page).locator(".lens-tile-frame").first().hover();
    await right(page).getByRole("button", { name: /^Close / }).first().click();
    await expect(page.locator('[data-region="right"]')).toHaveCount(0);
    await expect(frames(main(page))).toHaveCount(1);

    // no horizontal overflow
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
}

test("bottom dock opens as a real drawer row and closes", async ({ page }) => {
  await openHarness(page, 1440);
  await expect(page.locator(".lens-tiled-dock")).toHaveCount(0);
  await page.getByRole("button", { name: "Open bottom" }).click();
  const dock = page.locator(".lens-tiled-dock");
  await expect(dock).toBeVisible();
  // the dock sits BELOW the content row (a real row, not an overlay)
  const dockBox = (await dock.boundingBox())!;
  const rowBox = (await page.locator(".lens-tiled-content-row").boundingBox())!;
  expect(dockBox.y).toBeGreaterThan(rowBox.y + rowBox.height - 4);
  await page.getByRole("button", { name: "Close bottom" }).click();
  await expect(page.locator(".lens-tiled-dock")).toHaveCount(0);
});

test("maximize is bounded by the left rail", async ({ page }) => {
  await openHarness(page, 1440);
  const rail = page.locator(".lens-tiled-rail");
  await expect(rail).toBeVisible();
  const railBox = (await rail.boundingBox())!;
  await main(page).locator(".lens-tile-frame").first().hover();
  await main(page).getByRole("button", { name: /^Maximize / }).first().click();
  const layer = page.locator(".lens-tile-maximized-layer");
  await expect(layer).toBeVisible();
  const layerBox = (await layer.boundingBox())!;
  // maximized content starts at/after the rail's right edge (does not cover rail)
  expect(layerBox.x).toBeGreaterThanOrEqual(railBox.x + railBox.width - 2);
  await layer.getByRole("button", { name: /^Restore / }).click();
  await expect(page.locator(".lens-tile-maximized-layer")).toHaveCount(0);
});

test("right region close + restore round-trips via header-style controls", async ({ page }) => {
  await openHarness(page, 1440);
  await expect(page.locator('[data-region="right"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Restore right region" }).click();
  await expect(frames(right(page))).toHaveCount(1);
  await page.getByRole("button", { name: "Close right region" }).click();
  await expect(page.locator('[data-region="right"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Restore right region" }).click();
  await expect(frames(right(page))).toHaveCount(1);
});

test("right region tile maximize opens and restores the maximized layer", async ({ page }) => {
  await openHarness(page, 1440);
  await page.getByRole("button", { name: "Restore right region" }).click();
  await expect(frames(right(page))).toHaveCount(1);

  await right(page).getByRole("button", { name: "Maximize Explorer" }).click();
  const layer = page.locator(".lens-tile-maximized-layer");
  await expect(layer).toBeVisible();
  await expect(layer).toHaveAttribute("data-region", "right");

  await layer.getByRole("button", { name: "Restore Explorer" }).click();
  await expect(layer).toHaveCount(0);
  await expect(frames(right(page))).toHaveCount(1);
});

test("floating: a surface floats out of its region and closes", async ({ page }) => {
  await openHarness(page, 1440);
  await expect(page.locator(".lens-floating-surface")).toHaveCount(0);
  await page.getByRole("button", { name: "Restore right region" }).click();
  await page.getByRole("button", { name: "Float explorer" }).click();
  const floatWin = page.locator(".lens-floating-surface");
  await expect(floatWin).toHaveCount(1);
  // explorer left the right region (only context remains there)
  await expect(frames(right(page))).toHaveCount(1);
  await floatWin.getByRole("button", { name: /^Close / }).click();
  await expect(page.locator(".lens-floating-surface")).toHaveCount(0);
});

test("real app renders the tiled workbench by default", async ({ page }) => {
  await page.addInitScript(() => {
    try {
      window.localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  // The tiled workbench is the default render path; its root must mount even if
  // backend-dependent surface bodies show their own error/empty states.
  await expect(page.locator(".lens-tiled-root")).toBeAttached({ timeout: 15000 });
  await expect(page.locator('[data-region="main"]')).toBeAttached();
  await expect(page.getByText(/^Unknown pane:/)).toHaveCount(0);
});

test("real app right rail content starts below the app header", async ({ page }) => {
  await page.addInitScript(() => {
    try {
      window.localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await page.setViewportSize({ width: 1162, height: 1277 });
  await page.goto("/");
  await expect(page.locator(".lens-tiled-root")).toBeAttached({ timeout: 15000 });
  await page.getByTitle("Show side panel").click();
  await expect(page.locator('.lens-tile-region[data-region="right"]')).toBeAttached();

  const geometry = await page.evaluate(() => {
    const header = document.querySelector(".lens-app-header")?.getBoundingClientRect();
    const rightFrame = document
      .querySelector('.lens-tile-region[data-region="right"] .lens-tile-frame')
      ?.getBoundingClientRect();
    return {
      headerBottom: header?.bottom ?? 0,
      rightFrameTop: rightFrame?.top ?? 0,
    };
  });

  expect(geometry.rightFrameTop).toBeGreaterThanOrEqual(geometry.headerBottom - 1);
});
