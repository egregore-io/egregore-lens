// One-off: screenshot the live left rail. argv[2] = out.png, argv[3] = CDP port (default 9230).
import { chromium } from "playwright";
const browser = await chromium.connectOverCDP(
  `http://127.0.0.1:${process.argv[3] ?? "9230"}`,
);
const page = browser.contexts()[0].pages()[0];
const rail = page.locator(".lens-projects-rail").first();
await rail.screenshot({ path: process.argv[2] });
process.exit(0);
