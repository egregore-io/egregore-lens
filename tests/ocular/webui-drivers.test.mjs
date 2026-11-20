import { describe, expect, it, vi } from "vitest";

import {
  WebuiDriver,
  assertExactlyOneArticle,
  assertProgressiveArticleGrowth,
  assertQueueTrace,
  chooseAgentSurface,
  validateSurfaceLinks,
} from "./webui-drivers.mjs";

describe("WebUI exact human-surface drivers", () => {
  const links = {
    channels: [
      { href: "/c/v015-bp-" + "x".repeat(200), text: "#huge" },
      { href: "/c/v015-soak", text: "#v015-soak" },
    ],
    dms: [
      { href: "/dm/v015-claude", label: "Open DM v015-claude" },
      { href: "/dm/v015-codex", label: "Open DM v015-codex" },
    ],
    sessions: [
      { href: "/agent/v015-claude:s_claude", label: "Open session v015-claude" },
      { href: "/agent/v015-codex:s_codex", label: "Open session v015-codex" },
    ],
  };

  it("requires distinct visible channel, DM, and direct-session links", () => {
    expect(validateSurfaceLinks(links)).toBe(true);
    expect(() => validateSurfaceLinks({ ...links, dms: [] })).toThrow(/DM/);
    expect(() => validateSurfaceLinks({
      ...links,
      sessions: [{ href: "/dm/v015-codex", label: "Open session v015-codex" }],
    })).toThrow(/session route/);
  });

  it("prefers the healthy Codex target and preserves its exact DM/session pair", () => {
    expect(chooseAgentSurface(links)).toEqual({
      name: "v015-codex",
      dmHref: "/dm/v015-codex",
      sessionHref: "/agent/v015-codex:s_codex",
    });
  });

  it("clicks only exact accessible route selectors and the exact composer", async () => {
    const client = {
      clickSelector: vi.fn().mockResolvedValue(undefined),
      typeText: vi.fn().mockResolvedValue(undefined),
      pressEnter: vi.fn().mockResolvedValue(undefined),
    };
    const driver = new WebuiDriver(client, { pollMs: 0 });

    await driver.openHref("/agent/v015-codex:s_codex");
    await driver.send("V015_EXACT");

    expect(client.clickSelector.mock.calls).toEqual([
      ['nav a[href="/agent/v015-codex:s_codex"]'],
      ['main [role="textbox"]'],
    ]);
    expect(client.typeText).toHaveBeenCalledWith("V015_EXACT");
    expect(client.pressEnter).toHaveBeenCalledOnce();
  });
});

describe("WebUI outcome predicates", () => {
  it("requires exactly one attributed article, not duplicate descendant text nodes", () => {
    const rows = [
      { text: "operator you V015_ONE", isYou: true },
      { text: "codex agent V015_ONE", isYou: false },
    ];
    expect(assertExactlyOneArticle(rows, "V015_ONE", { isYou: true })).toBe(true);
    expect(assertExactlyOneArticle(rows, "V015_ONE", { isYou: false })).toBe(true);
    expect(() => assertExactlyOneArticle([...rows, rows[0]], "V015_ONE", { isYou: true }))
      .toThrow(/2 attributed articles/);
  });

  it("requires two strict assistant-paint growth boundaries", () => {
    expect(assertProgressiveArticleGrowth([12, 18, 31])).toBe(true);
    expect(() => assertProgressiveArticleGrowth([0, 31, 31])).toThrow(/progressive/);
    expect(() => assertProgressiveArticleGrowth([31])).toThrow(/progressive/);
  });

  it("requires active, queued, and clear states in order", () => {
    expect(assertQueueTrace(["clear", "active", "pending", "active", "clear"]))
      .toBe(true);
    expect(() => assertQueueTrace(["clear", "active", "clear"]))
      .toThrow(/pending/);
    expect(() => assertQueueTrace(["active", "pending", "active"]))
      .toThrow(/clear/);
  });
});
