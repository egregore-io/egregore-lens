import assert from "node:assert/strict";

export async function checkWarmSwitch({ page, nav, commands, counts, deltas, hold }) {
  const chats = nav.getByRole("button", { name: "Chats" });
  const row = name => page.locator("[data-phone-chats]").getByText(name, { exact: true });
  const body = text => page.locator(".nx-main:visible").getByText(text, { exact: true });
  const lake = body("Lake's saved page");
  const river = body("Latest submission");
  await row("Lake").tap();
  await lake.waitFor();
  await chats.tap();
  await row("River").tap();
  await river.waitFor();
  await page.waitForTimeout(500);
  hold();
  await page.reload({ waitUntil: "domcontentloaded" });
  await nav.waitFor({ timeout: 15000 });
  await chats.tap();
  await row("Lake").waitFor();
  assert(deltas.includes("nexus.members"), "Roster reload did not negotiate an unchanged revision");
  const observations = counts["nexus.observe_tail"];
  await row("Lake").tap();
  await lake.waitFor();
  assert.equal(await river.count(), 0);
  assert.equal(await page.locator("[data-phone-composer]:visible").count(), 0);
  assert.equal(counts["nexus.observe_tail"], observations);
  assert(!commands.has("nexus.rail_unread") && !commands.has("nexus.rail_seen"));
  await chats.tap();
  await row("River").tap();
  await river.waitFor();
  assert.equal(await lake.count(), 0);
}
