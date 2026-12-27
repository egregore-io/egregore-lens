// The line breaks while messages are on their way to an agent. The phone comes back over a slow line that loses
// packets, with a chat and a board of real size, and says of each message what became of it:
//   A  the computer took it, only the answer was lost with the line
//   B  it never reached the computer
//   C  the line breaks again before the second answer
//   D  it got lost twice: the phone says that it did not arrive and offers it again, under the same ID
// Each stands in the chat once, the computer got each once, and the rows of the chat stay on the screen meanwhile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { assertOnce, main, openChat, pendingCount, root, rowCount, send, startChain } from "./phone-stability-harness.mjs";

console.info = () => {};
const line = process.env.LINE || "delay 80ms loss 3% rate 240kbit";
const within = Number(process.env.LIMIT || 5);
const traffic = from => {
  if (process.env.TRAFFIC) for (const row of chain.relay.traffic.filter(row => row.at >= from)) {
    console.log(`   asked ${(row.asked ?? row.at) - from} ms, handed to the line ${row.at - from} ms, ${row.bytes} bytes, ${row.name}${/transcript|tail|recovery/.test(row.name) ? " " + JSON.stringify({ ...row.args, name: undefined, agentId: undefined, sessionId: undefined, gateway: undefined, expectedGatewayUrl: undefined }) : ""}`);
  }
};
const cases = (process.env.CASES || "A,B,C,D").split(",");
const chain = await startChain(resolve(root, process.env.LENS_TEST_DIST || "dist"), { heavy: true, heartbeat: 60_000 });
const browser = await chromium.launch({ executablePath: process.env.LENS_TEST_CHROMIUM || undefined });
const faults = [], failures = [];
const { page } = await openChat(browser, chain.relay.origin, { faults });
await page.waitForTimeout(6000);
execFileSync("tc", ["qdisc", "add", "dev", "lo", "root", "netem", ...line.split(" ")]);
const until = async (what, seconds = 30) => { for (let i = 0; i < seconds * 10 && !what(); i++) await new Promise(r => setTimeout(r, 100)); assert(what(), "did not happen: " + what); };
const shots = process.env.LENS_PHONE_STABILITY_SHOTS;
/** Everything the chat says below the last saved row: messages, their state, the strip above the message box. */
const words = () => page.evaluate(() => {
  const all = [document.querySelector(".lens-connection:not([hidden])")?.innerText, ...[...document.querySelectorAll(".nx-main")]
    .filter(node => node.checkVisibility()).map(node => node.innerText.replace(/\s+/g, " ").slice(-230))];
  return all.filter(Boolean).join(" | ");
}).catch(() => "");

async function check(name, texts, breakLine) {
  for (const text of texts) await send(page, text);
  await breakLine(texts);
  const broke = Date.now(), seconds = () => ((Date.now() - broke) / 1000).toFixed(1);
  let was = "", settled = 0, blank = 0, back = 0;
  for (let i = 0; i < 600 && !settled; i++) {
    const [visible, said, ...counts] = await Promise.all([
      main(page).getByText("Latest submission", { exact: true }).count(), words(),
      ...texts.flatMap(text => [rowCount(page, text), pendingCount(page, text)])]);
    if (!visible) blank += 1;
    // How long the line itself needs to come back is chance: the first handshake can get lost, too.
    if (await page.evaluate(() => document.querySelector(".lens-connection")?.dataset.state === "connected")) back ||= Date.now();
    else back = 0;
    const now = said.replace(/\s+/g, " ").replace(/next try in \d+s/, "next try").slice(0, 300);
    if (now !== was && shots) await page.screenshot({ path: `${shots}/${name}-${seconds()}.png` });
    if (now !== was) console.log(name, seconds() + "s", JSON.stringify(was = now));
    const waiting = counts.reduce((all, count, n) => all + (n % 2 ? count : Number(count !== 1)), 0);
    if (!waiting && !/Retry|not delivered|unknown|unconfirmed|checking whether/i.test(said)) settled = Date.now();
    await page.waitForTimeout(200);
  }
  console.log(name, settled ? `sent, as the phone says after ${((settled - broke) / 1000).toFixed(1)} s, ${((settled - back) / 1000).toFixed(1)} s after the line was back` : "never settled", "| rows of the chat missing:", blank, "times");
  traffic(broke);
  try {
    for (const text of texts) await assertOnce(chain.backend, chain.relay, text);
    assert.equal(blank, 0, "the rows of the chat went away while the line was down");
    assert(settled && settled - back <= within * 1000, `not said within ${within} s after the line was back`);
    for (const text of texts) assert.equal(await rowCount(page, text), 1);
  } catch (error) { failures.push(name + ": " + error.message.split("\n")[0]); }
}

if (cases.includes("A")) await check("A", ["Taken, answer lost one", "Taken, answer lost two"], async texts => {
  // A message that Nexus took: the computer is asked, the answer finds nobody.
  chain.backend.hold(true);
  await send(page, texts[0] + " three"); texts.push(texts[0] + " three");
  await until(() => chain.backend.heldCount() >= 1);
  chain.relay.killAll();
  await new Promise(r => setTimeout(r, 200));
  chain.backend.changeTicket(1500, { title: "Changed meanwhile" });
  chain.backend.hold(false);
});
if (cases.includes("B")) await check("B", [], async texts => {
  chain.relay.stall();
  for (const text of ["Never arrived one", "Never arrived two"]) { await send(page, text); texts.push(text); }
  await page.waitForTimeout(1000);
  chain.relay.killAll();
});
if (cases.includes("C")) await check("C", [], async texts => {
  chain.backend.hold(true);
  await send(page, "Two answers lost"); texts.push("Two answers lost");
  await until(() => chain.backend.heldCount() === 1);
  chain.relay.killAll();
  await until(() => chain.backend.heldCount() === 2, 40);
  chain.relay.killAll();
  await new Promise(r => setTimeout(r, 200));
  chain.backend.hold(false);
});
const startedD = Date.now();
if (cases.includes("D")) try {
  const text = "Lost on the way twice";
  chain.relay.loseMessages(2);
  await send(page, text);
  await until(() => chain.relay.lostMessages() === 1);
  chain.relay.killAll();
  await until(() => chain.relay.lostMessages() === 2, 40);
  chain.relay.killAll();
  const from = Date.now();
  const retry = main(page).getByRole("button", { name: /^Retry/ }).last();
  await main(page).getByText(/did not reach your computer/i).waitFor({ timeout: 40_000 });
  await retry.waitFor();
  const said = await words();
  assert.match(said, /did not reach your computer/i);
  assert.equal(chain.backend.transcript.filter(row => row.text === text).length, 0);
  console.log("D offered again after", ((Date.now() - from) / 1000).toFixed(1), "s");
  if (shots) await page.screenshot({ path: `${shots}/D-offered.png` });
  const ids = new Set(chain.relay.frames.filter(frame => frame.command === "nexus.prompt").map(frame => frame.clientMessageId).slice(-2));
  await retry.tap();
  const { clientMessageId } = await assertOnce(chain.backend, chain.relay, text);
  assert.deepEqual([...ids], [clientMessageId], "It went again under another ID");
  for (let i = 0; i < 100 && (await rowCount(page, text) !== 1 || await pendingCount(page, text)); i++) await page.waitForTimeout(200);
  assert.deepEqual([await rowCount(page, text), await pendingCount(page, text)], [1, 0]);
  console.log("D sent once, under the ID it had");
} catch (error) {
  if (shots) await page.screenshot({ path: `${shots}/D-failed.png` });
  console.log("D", await words());
  traffic(startedD);
  if (process.env.TRAFFIC) console.log(chain.relay.frames.slice(-12).map(({ command, at, dropped }) => ({ command, at: at - startedD, dropped })));
  failures.push("D: " + error.message.split("\n")[0]);
}
execFileSync("tc", ["qdisc", "del", "dev", "lo", "root"]);
console.log("page faults:", faults, "| cuts by the heartbeat:", chain.relay.cuts.length);
console.log(failures.length ? "FAILED\n" + failures.join("\n") : "ok - every message says what became of it");
process.exit(failures.length ? 1 : 0);
