import assert from "node:assert/strict";

// A clean desktop profile with a local reviewed archive, opened at the Plugins page.
export async function installWander(page, backToPlugins) {
  const grid = page.locator(".lens-plugin-grid");
  const card = grid.locator("li").filter({ has: page.getByText("Wander", { exact: true }) });
  const install = card.getByRole("button", { name: "Install Wander" });
  await install.waitFor();
  const labels = await grid.locator(".lens-plugin-name b").allTextContents();
  assert(!labels.includes("Nexus") && !labels.includes("Build queue"));
  assert(labels.includes("Project Management"));
  assert.equal(await grid.last().getByText("Wander", { exact: true }).count(), 1);
  await install.click();
  await page.locator("#pane #code").waitFor();
  await backToPlugins();
  const enabled = card.getByRole("switch");
  await enabled.waitFor();
  assert.equal(await grid.first().getByText("Wander", { exact: true }).count(), 1);
  for (const state of [false, true]) {
    await enabled.click();
    await card.locator('[role=switch][aria-checked="' + state + '"]').waitFor();
  }
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  await install.waitFor();
  assert.equal(await grid.first().getByText("Wander", { exact: true }).count(), 0);
}
