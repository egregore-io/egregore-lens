import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { signInWebui } from "./webui-auth.mjs";

describe("WebUI visible sign-in", () => {
  it("drives the run-bound human through the painted login form", async () => {
    const runId = "v015-visible-login";
    const digest = createHash("sha256").update(runId).digest("hex");
    const client = {
      evaluate: vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
      clickSelector: vi.fn().mockResolvedValue(undefined),
      typeText: vi.fn().mockResolvedValue(undefined),
    };

    await expect(signInWebui(client, { runId, pollMs: 0 })).resolves.toBe(true);
    expect(client.clickSelector.mock.calls).toEqual([
      ["#nexus-login-name"],
      ["#nexus-login-password"],
      ['button[type="submit"]'],
    ]);
    expect(client.typeText.mock.calls).toEqual([
      [`v015-ws-${digest.slice(0, 12)}`],
      [`v015-ws-${digest.slice(0, 24)}`],
    ]);
  });

  it("does nothing when the browser is already authenticated", async () => {
    const client = {
      evaluate: vi.fn().mockResolvedValue(false),
      clickSelector: vi.fn(),
      typeText: vi.fn(),
    };

    await expect(signInWebui(client, {
      runId: "v015-already-authenticated",
      pollMs: 0,
    })).resolves.toBe(false);
    expect(client.clickSelector).not.toHaveBeenCalled();
    expect(client.typeText).not.toHaveBeenCalled();
  });
});
