import type { Page } from "@playwright/test";

export async function gotoApp(page: Page): Promise<void> {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto("/?app-test=1");
}

export async function readInteractions(page: Page): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(() => {
    const w = window as unknown as { __lensInteractions?: { recent: (n: number) => unknown[] } };
    return (w.__lensInteractions?.recent(60) ?? []) as Array<Record<string, unknown>>;
  });
}

export async function presentSurfaces(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __lensInteractions?: { present: () => string[] } };
    return w.__lensInteractions?.present() ?? [];
  });
}
