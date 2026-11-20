const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const WEBUI_SELECTORS = Object.freeze({
  channel: 'nav a[href^="/c/"]',
  dm: 'nav a[aria-label^="Open DM "]',
  session: 'nav a[aria-label^="Open session "]',
  composer: 'main [role="textbox"]',
  log: 'main [role="log"]',
  status: 'main [role="status"][aria-label="Session transport status"]',
});

function surfaceName(label, prefix) {
  return typeof label === "string" && label.startsWith(prefix)
    ? label.slice(prefix.length)
    : null;
}

export function validateSurfaceLinks(links) {
  if (!Array.isArray(links?.channels) || !links.channels.some((row) => row.href?.startsWith("/c/"))) {
    throw new Error("no visible channel/thread route");
  }
  if (!Array.isArray(links?.dms) || !links.dms.some((row) => row.href?.startsWith("/dm/"))) {
    throw new Error("no visible DM route");
  }
  if (!Array.isArray(links?.sessions) || !links.sessions.some((row) => row.href?.startsWith("/agent/"))) {
    throw new Error("no visible direct-session route");
  }
  const dmNames = new Set(links.dms.map((row) => surfaceName(row.label, "Open DM ")).filter(Boolean));
  const sessionNames = links.sessions
    .map((row) => surfaceName(row.label, "Open session "))
    .filter(Boolean);
  if (!sessionNames.some((name) => dmNames.has(name))) {
    throw new Error("visible DM and session routes do not share an agent identity");
  }
  return true;
}

export function chooseAgentSurface(links) {
  validateSurfaceLinks(links);
  const dms = new Map(links.dms.map((row) => [surfaceName(row.label, "Open DM "), row]));
  const candidates = links.sessions
    .map((row) => ({
      name: surfaceName(row.label, "Open session "),
      session: row,
    }))
    .filter(({ name }) => name && dms.has(name))
    .sort((a, b) => {
      const ac = /codex/i.test(a.name) ? 0 : 1;
      const bc = /codex/i.test(b.name) ? 0 : 1;
      return ac - bc || a.name.localeCompare(b.name);
    });
  const chosen = candidates[0];
  if (!chosen) throw new Error("no paired DM/session target");
  return {
    name: chosen.name,
    dmHref: dms.get(chosen.name).href,
    sessionHref: chosen.session.href,
  };
}

export function chooseThreadSurface(links) {
  validateSurfaceLinks(links);
  const rows = links.channels
    .filter((row) => row.href?.startsWith("/c/"))
    .sort((a, b) => a.href.length - b.href.length || a.href.localeCompare(b.href));
  if (!rows[0]) throw new Error("no visible channel/thread route");
  return rows[0];
}

export function assertExactlyOneArticle(rows, marker, { isYou } = {}) {
  const matching = rows.filter((row) => row.text.includes(marker) &&
    (isYou === undefined || row.isYou === isYou));
  if (matching.length !== 1) {
    throw new Error(`${marker} painted in ${matching.length} attributed articles (want exactly one)`);
  }
  return true;
}

export function assertProgressiveArticleGrowth(samples) {
  let growths = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index] > samples[index - 1]) growths += 1;
  }
  if (growths < 2) {
    throw new Error(`assistant article was not progressive: [${samples.join(",")}]`);
  }
  return true;
}

export function assertQueueTrace(trace) {
  const active = trace.indexOf("active");
  const pending = trace.indexOf("pending", active + 1);
  const clear = trace.indexOf("clear", pending + 1);
  if (active < 0) throw new Error(`queue trace never became active: [${trace.join(",")}]`);
  if (pending < 0) throw new Error(`queue trace never showed pending work: [${trace.join(",")}]`);
  if (clear < 0) throw new Error(`queue trace never returned clear: [${trace.join(",")}]`);
  return true;
}

export class WebuiDriver {
  constructor(client, { pollMs = 200 } = {}) {
    this.client = client;
    this.pollMs = pollMs;
  }

  async waitFor(read, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
      await sleep(this.pollMs);
    }
  }

  async surfaceLinks() {
    return this.client.evaluate(`(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const rows = (selector, prefix) => [...document.querySelectorAll(selector)]
        .filter(visible)
        .map((el) => ({
          href: el.getAttribute("href"),
          label: prefix ? el.getAttribute("aria-label") : undefined,
          text: prefix ? undefined : (el.textContent || "").trim().slice(0, 120),
        }));
      return {
        channels: rows(${JSON.stringify(WEBUI_SELECTORS.channel)}, false),
        dms: rows(${JSON.stringify(WEBUI_SELECTORS.dm)}, true),
        sessions: rows(${JSON.stringify(WEBUI_SELECTORS.session)}, true),
      };
    })()`);
  }

  async waitForSurfaces(timeoutMs = 30_000) {
    return this.waitFor(async () => {
      const links = await this.surfaceLinks();
      try {
        validateSurfaceLinks(links);
        return links;
      } catch {
        return null;
      }
    }, timeoutMs, "visible channel, DM, and session surfaces");
  }

  async openHref(href) {
    const selector = `nav a[href=${JSON.stringify(href)}]`;
    await this.client.clickSelector(selector);
  }

  async waitForPath(prefix, timeoutMs = 15_000) {
    return this.waitFor(
      () => this.client.evaluate(`location.pathname.startsWith(${JSON.stringify(prefix)})`),
      timeoutMs,
      `route ${prefix}`,
    );
  }

  async send(text) {
    await this.client.clickSelector(WEBUI_SELECTORS.composer);
    await this.client.typeText(text);
    await this.client.pressEnter();
  }

  async articles(marker = "") {
    return this.client.evaluate(`(() => {
      const marker = ${JSON.stringify(marker)};
      return [...document.querySelectorAll(${JSON.stringify(`${WEBUI_SELECTORS.log} article`)})]
        .map((article) => {
          const leaves = [...article.querySelectorAll("*")].filter((el) => !el.children.length);
          return {
            text: (article.textContent || "").trim(),
            isYou: leaves.some((el) => (el.textContent || "").trim() === "you"),
            streaming: !!article.querySelector('[aria-label="Streaming"]'),
          };
        })
        .filter((row) => !marker || row.text.includes(marker));
    })()`);
  }

  async waitForArticle(marker, { isYou, timeoutMs = 120_000 } = {}) {
    return this.waitFor(async () => {
      const rows = await this.articles(marker);
      return rows.find((row) => isYou === undefined || row.isYou === isYou) ?? null;
    }, timeoutMs, `${isYou === false ? "agent" : isYou === true ? "human" : ""} article ${marker}`.trim());
  }

  async waitForProgressiveAgentArticle(marker, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    const samples = [];
    let last = -1;
    for (;;) {
      const rows = await this.articles(marker);
      const row = rows.find((candidate) => !candidate.isYou);
      const length = row?.text.length ?? 0;
      if (length > 0 && length !== last) {
        samples.push(length);
        last = length;
      }
      try {
        assertProgressiveArticleGrowth(samples);
        return samples;
      } catch {
        if (Date.now() > deadline) {
          throw new Error(`timeout: progressive agent article ${marker}; samples=[${samples.join(",")}]`);
        }
      }
      await sleep(Math.min(this.pollMs, 100));
    }
  }

  async status() {
    return this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(WEBUI_SELECTORS.status)});
      if (!el) return null;
      return {
        state: el.getAttribute("data-queue-state"),
        pending: Number(el.getAttribute("data-queue-pending") || "0"),
        live: el.getAttribute("data-session-live") === "true",
        text: (el.textContent || "").trim(),
      };
    })()`);
  }

  async waitForStatus(state, timeoutMs = 120_000) {
    return this.waitFor(async () => {
      const status = await this.status();
      return status?.state === state ? status : null;
    }, timeoutMs, `session status ${state}`);
  }

  async reload() {
    if (typeof this.client.reload === "function") await this.client.reload();
    else await this.client.send("Page.reload", {});
    await this.waitFor(
      () => this.client.evaluate('document.readyState === "complete"'),
      30_000,
      "page reload",
    );
  }
}
