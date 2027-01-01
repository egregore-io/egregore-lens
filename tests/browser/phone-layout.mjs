import assert from "node:assert/strict";

async function checkTouchDismiss(page, row) {
  const sheet = page.locator(".lens-phone-sheet:visible");
  const close = sheet.locator('.lens-phone-sheet-head [aria-label="Close"]');
  const cdp = await page.context().newCDPSession(page);
  try {
    for (const method of ["X", "backdrop", "X with thumb movement"]) {
      await row.tap();
      await close.waitFor({ timeout: 1800 });
      const box = await close.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44);
      if (method === "X") await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      else if (method === "backdrop") await page.touchscreen.tap(32, 64);
      else {
        // Keep the entire touch within the button, including a small drift.
        const point = dy => [{ x: box.x + box.width / 2, y: box.y + box.height / 2 + dy }];
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(7) });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
      await sheet.waitFor({ state: "hidden", timeout: 1200 }).catch(() => assert.fail(method + " didn't close the agent sheet"));
      await row.waitFor({ timeout: 1800 });
    }
  } finally {
    await cdp.detach();
  }
}

// Exercise the real responsive surfaces under phone-sized visual viewports.
// The reduced portrait height models Android's interactive-widget=resizes-content.
async function inspect(page, width, name) {
  for (const [w, h] of [[width, 844], [844, width], [width, 412], [844, width - 140]]) {
    if ((name === "River" || name === "Chat") && (h === 412 || h < width)) {
      await page.locator(".lens-composer-input:visible").first().focus();
    }
    await page.setViewportSize({ width: w, height: h });
    await page.waitForFunction(() => document.body.clientHeight <= visualViewport.height + 1 &&
      document.body.clientHeight >= visualViewport.height - 1);
    // Measure the painted frame after the viewport ResizeObserver has fired.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const issues = await page.evaluate(screen => {
      const issues = [];
      const visible = selector => [...document.querySelectorAll(selector)].filter(el => el.clientWidth > 0);
      const [nav] = visible(".lens-phone-nav");
      // With a keyboard on the screen the three signs give way to what is written.
      const keyboard = document.documentElement.hasAttribute("data-phone-keyboard");
      if (!nav && !keyboard) return ["No bottom navigation"];
      const navBox = nav?.getBoundingClientRect() ?? { top: innerHeight, bottom: innerHeight };
      if (document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth) issues.push("page overflow");
      for (const button of visible(".lens-phone-nav button, .lens-phone-head > button, .lens-phone-title-slot button")) {
        const { top, bottom, left, right } = button.getBoundingClientRect();
        if (top < -1 || bottom > innerHeight + 1 || left < -1 || right > innerWidth + 1) {
          issues.push("Clipped " + (button.innerText || button.ariaLabel));
        }
      }
      const bottomInset = nav ? parseFloat(getComputedStyle(nav).paddingBottom) : 8;
      if (bottomInset < 8 || navBox.bottom > innerHeight + 1) issues.push("clipped safe area");
      if (screen === "Workspace") {
        const [rail] = visible(".lens-rail-merged");
        if (rail && rail.scrollHeight > rail.clientHeight + 1 && getComputedStyle(rail).overflowY === "hidden") {
          issues.push("Some rail controls are unreachable");
        }
      }
      for (const el of visible(".lens-phone-nav, .lens-phone-head, .lens-composer-chrome, .lens-composer-chip-model")) {
        if (el.scrollWidth > el.clientWidth + 1) issues.push(el.className + " " + el.scrollWidth + " > " + el.clientWidth);
      }
      if (screen === "River") {
        const [main] = visible(".nx-main");
        const history = main.querySelector(".lens-copilot__messages");
        const composer = main.querySelector(".lens-chat-shell-bottom-chrome");
        const box = history.getBoundingClientRect();
        if (box.height <= 0 || box.bottom > composer.getBoundingClientRect().top + 1) {
          issues.push("composer overlaps history: h=" + box.height + ", bottom=" + box.bottom + ", composer=" + composer.getBoundingClientRect().top);
        }
        if (composer.getBoundingClientRect().bottom > navBox.top + 1) issues.push("navigation overlaps composer");
        const last = [...history.querySelectorAll("*")].find(node => !node.children.length && node.textContent === "Latest submission");
        if (!last || last.getBoundingClientRect().bottom > box.bottom + 1) {
          issues.push("last message not visible, gap=" + (history.scrollHeight - history.scrollTop - history.clientHeight)
            + ", detached=" + !!history.querySelector("[data-lens-jump-to-latest]"));
        }
        if (visible(".lens-surface-frame-identity").some(e => e.innerText.includes("River"))) issues.push("duplicate identity");
      }
      return issues;
    }, name);
    assert.deepEqual(issues, [], name + " " + w + "x" + h + ": " + issues.join(", "));
  }
  await page.setViewportSize({ width, height: 844 });
  await page.waitForFunction(() => Math.abs(document.body.clientHeight - 844) <= 1);
}

export async function auditPhoneLayout(page, width, name) {
  if (name === "Chat") {
    // A true edge-to-edge browser reserves space for the Android controls.
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 32 } });
      await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector(".lens-phone-nav")).paddingBottom) >= 32);
      const bottom = await page.locator(".lens-phone-nav button").first().evaluate(el => el.getBoundingClientRect().bottom);
      assert(bottom <= 844 - 32, "navigation crosses Android controls");
    } finally {
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
      await cdp.detach();
    }
  }
  await inspect(page, width, name);
  if (name === "Chats") {
    const row = page.locator("[data-phone-chats]").getByText("River", { exact: true });
    await row.tap();
    await row.waitFor({ state: "hidden", timeout: 1800 });
    const chip = page.locator(".nx-main:visible").getByRole("button", { name: /@Lake/ }).first();
    await chip.waitFor();
    // The first tap opens the sheet immediately. Tap the same screen point,
    // just as a finger does, even though the sheet now covers the chip.
    const box = await chip.boundingBox();
    assert(box);
    // Measure in the renderer, without including the Playwright round trip.
    await chip.evaluate(element => {
      element.addEventListener("pointerup", () => {
        const start = performance.now();
        const observeFrame = () => {
          const sheet = document.querySelector(".lens-phone-sheet");
          if (sheet?.getClientRects().length) {
            document.documentElement.dataset.peekMs = String(performance.now() - start);
          } else if (performance.now() - start < 500) requestAnimationFrame(observeFrame);
        };
        requestAnimationFrame(observeFrame);
      }, { once: true });
    });
    const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await tap();
    const ms = await page.waitForFunction(() => document.querySelector("[data-peek-ms]")?.dataset.peekMs,
      null, { timeout: 500 });
    const elapsed = Math.round(Number(await ms.jsonValue()));
    console.log("First visible phone peek:", width, elapsed + "ms");
    assert(elapsed < 100, "phone peek missed 100 ms first-frame budget");
    const compact = await page.locator(".lens-phone-sheet").evaluate(sheet =>
      sheet.getBoundingClientRect().height <= Math.max(292, window.innerHeight / 2) + 1 &&
      !sheet.querySelector(".lens-agent-peek-roles,.lens-phone-peek-metrics,.lens-phone-peek-turn,.lens-phone-peek-hint"));
    assert(compact, "phone peek should open at most half-height without desktop detail");
    await tap();
    await page.locator(".lens-phone-sheet").waitFor({ state: "hidden", timeout: 1800 });
    await page.locator(".lens-phone-identity:visible").filter({hasText:"Lake"}).waitFor();
    await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
    await inspect(page, width, "River");
    if (width === 390) {
      const sheet = page.locator(".lens-phone-sheet:visible");
      const river = page.locator(".lens-phone-identity:visible").filter({ hasText: "River" });
      const lake = page.locator(".lens-phone-identity:visible").filter({ hasText: "Lake" });
      const arrow = name => page.locator(".lens-phone-head").getByRole("button", { name, exact: true });
      await page.evaluate(() => history.back());
      await river.waitFor();
      assert.equal(await sheet.count(), 0);
      await chip.tap();
      await sheet.waitFor({ timeout: 1800 });
      await page.evaluate(() => window.dispatchEvent(new Event("lens:android-back", { cancelable: true })));
      await sheet.waitFor({ state: "hidden", timeout: 1800 });
      await river.waitFor();
      await page.evaluate(() => history.forward());
      await lake.waitFor();
      assert.equal(await sheet.count(), 0);
      await arrow("Back").tap();
      await river.waitFor();
      const onRiver = await page.evaluate(() => history.state.at);
      await chip.tap();
      await sheet.waitFor();
      await page.evaluate(() => history.back());
      await sheet.waitFor({ state: "hidden" });
      await page.waitForFunction(at => history.state.at === at, onRiver);
      assert(await river.isVisible(), "Back should dismiss only the peek");
      await chip.tap();
      await sheet.waitFor({ timeout: 1800 });
      const cdp = await page.context().newCDPSession(page);
      try {
        const swipe = async (selector, dy) => {
          const handle = await sheet.locator(selector).boundingBox();
          assert(handle);
          const point = delta => [{ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 + delta }];
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(dy) });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        };
        await swipe(".lens-phone-sheet-grip", -96);
        await page.locator('.lens-phone-sheet[data-tall]').waitFor({ timeout: 1800 });
        await swipe(".lens-peek-shell-head", 240);
        await sheet.waitFor({ state: "hidden", timeout: 1800 });
      } finally {
        await cdp.detach();
      }
      await page.evaluate(() => history.forward());
      await sheet.waitFor({ state: "hidden", timeout: 1800 });
      await page.locator(".lens-phone-identity:visible").filter({ hasText: "Lake" }).waitFor();
      await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor({ timeout: 1800 });
      // Exercise fresh opens after the cold first-paint and history checks.
      await checkTouchDismiss(page, chip);
      // The same chat is already active underneath Workspace. Its transcript
      // remains mounted even if the panel incorrectly keeps covering it.
      await chip.tap();
      await sheet.getByRole("button", { name: "Open chat", exact: true }).tap();
      await sheet.waitFor({ state: "hidden", timeout: 1800 });
      await lake.waitFor();
      await arrow("Back").tap();
      await river.waitFor();
      assert.equal(await sheet.count(), 0);
      await page.evaluate(() => history.forward());
      await lake.waitFor();
      assert.equal(await sheet.count(), 0);
      await row.waitFor({ state: "hidden", timeout: 1800 });
      await page.locator(".lens-phone-nav").getByRole("button", { name: "Chats" }).tap();
      await page.locator("[data-phone-chats]").getByText("Lake", { exact: true }).tap();
      await row.waitFor({ state: "hidden", timeout: 1800 });
      const chat = page.locator(".nx-main:visible");
      await chat.getByText("Latest submission", { exact: true }).waitFor({ timeout: 1800 });
      assert(await chat.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), "Open chat must reveal the conversation, not leave it behind Workspace");
      await chat.getByRole("link", { name: "Guide" }).first().tap();
      const drawer = page.getByRole("region", { name: "Browser drawer" });
      await drawer.waitFor({ timeout: 1800 });
      await drawer.frameLocator("iframe").getByText("Guide content").waitFor();
      await drawer.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
      const rect = await drawer.boundingBox();
      assert(rect.x > 0 && Math.abs(rect.x + rect.width - width) < 1, "Browser link opens on the right: " + JSON.stringify(rect));
      await page.evaluate(() => history.back());
      await drawer.waitFor({ state: "hidden", timeout: 1800 });
      await chat.getByText("Latest submission", { exact: true }).waitFor();
    }
  }
}
