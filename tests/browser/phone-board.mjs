// The board on the phone, with as many tickets as a real one has (2001, 8.5 MB):
//   a chat opens without it; the drawer shows whose tickets are whose from a small answer; the board comes as a lean
//   list; one ticket brings its own text; after a break only what changed comes.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { openChat, root, startChain, trafficTable, waitConnected } from "./phone-stability-harness.mjs";

console.info = () => {};
const chain = await startChain(resolve(root, process.env.LENS_TEST_DIST || "dist"), { heavy: true });
const { backend, relay } = chain;
const browser = await chromium.launch({ executablePath: process.env.LENS_TEST_CHROMIUM || undefined });
const faults = [];
const { page, nav } = await openChat(browser, relay.origin, { faults });
const shots = process.env.LENS_PHONE_STABILITY_SHOTS;
const shot = name => shots ? page.screenshot({ path: join(shots, name + ".png") }) : undefined;
const board = () => relay.traffic.filter(row => /^(board\.|projects\.action_board)/.test(row.name));
const bytes = rows => rows.reduce((all, row) => all + row.bytes, 0);
page.setDefaultTimeout(20_000);
try {
  await page.waitForTimeout(4000);
  assert.deepEqual(board(), [], "A chat alone asked for the board");
  console.log("ok - a chat opens without the board");

  await nav.getByRole("button", { name: "Chats" }).tap();
  const drawer = page.locator("[data-phone-more-drawer]");
  await drawer.getByRole("button", { name: "Workspace", exact: true }).tap();
  await drawer.getByText(/^Ticket 1321 /).waitFor();
  assert(bytes(board()) < 20_000, "The drawer asked for " + bytes(board()) + " bytes of the board");
  console.log("ok - the drawer shows the person's tickets from", bytes(board()), "bytes");
  await shot("board-drawer");

  let from = relay.traffic.length;
  await nav.getByRole("button", { name: "Board" }).tap();
  const list = page.locator(".lens-board-surface");
  await list.getByText(/^Ticket 1 /).first().waitFor();
  await list.getByText("Texts and linked files load when you open a ticket.").waitFor();
  const lists = relay.traffic.slice(from).filter(row => row.name === "board.items_list");
  assert.equal(lists.length, 1);
  assert(lists[0].bytes < 2_500_000, "The list has " + lists[0].bytes + " bytes");
  console.log("ok - the board opens with a lean list of", lists[0].bytes, "bytes");
  await page.waitForTimeout(9000);
  assert.equal(await page.locator(".lens-connection:not([hidden])").count(), 0, "Lens says that it is still loading, and the board is there");
  await shot("board-list");

  from = relay.traffic.length;
  await list.getByText(/^Ticket 1 /).first().tap();
  const text = backend.board[0].description.split(/[.\n]/)[0].slice(0, 40);
  await page.getByText(text).first().waitFor();
  assert.deepEqual(relay.traffic.slice(from).filter(row => /items_list|item_get/.test(row.name)).map(row => row.name), ["board.item_get"]);
  console.log("ok - a ticket brings its own text");
  await shot("board-ticket");

  from = relay.traffic.length;
  relay.killAll();
  backend.changeTicket(0, { title: "Renamed while the line was down" });
  await waitConnected(page);
  await page.getByText("Renamed while the line was down").first().waitFor();
  assert(!relay.traffic.slice(from).some(row => row.name === "board.items_list"), "The whole list came again after a break");
  console.log("ok - after a break only what changed comes:", bytes(board().filter(row => relay.traffic.indexOf(row) >= from)), "bytes");

  assert.deepEqual(faults, []);
} catch (error) {
  await shot("board-failed");
  console.log(trafficTable(relay.traffic).slice(0, 10));
  console.log((await page.evaluate(() => document.body.innerText)).slice(0, 600));
  if (process.env.DEBUG) console.log(await page.evaluate(() => [...document.querySelectorAll("[data-testid=chat-transcript-skeleton],[role=status],[aria-busy=true]")].map(n => [n.className, n.checkVisibility(), n.innerText.slice(0, 60)])));
  console.error("FAILED", error.message.split("\n").slice(0, 4).join("\n"));
  process.exit(1);
}
process.exit(0);
