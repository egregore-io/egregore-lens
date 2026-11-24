// @vitest-environment jsdom
// Lane control (board feature successor, Bravo 2026-11-24): the REAL planner,
// paused on A's profile read, sends nothing once Lens switched runtime: no
// profile write, no session, no column-enriched prompt. A fence, not
// end-to-end plan isolation.
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  visit: 1,
  profile: null as null | ((value: unknown) => void),
  saveProfileBundle: vi.fn(async () => undefined),
  newSession: vi.fn(async () => ({ session_id: "s-B" })),
  sendMessage: vi.fn(async () => ({ task_id: "t-B" })),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  currentActionItemsVisit: () => host.visit,
  supportsAgentExecution: () => true,
  onTurnComplete: async () => () => undefined,
  getMessages: async () => [],
  getActiveProfile: () => new Promise((resolve) => { host.profile = resolve; }),
  saveProfileBundle: host.saveProfileBundle,
  newSession: host.newSession,
  sendMessage: host.sendMessage,
}));

import { createActionPatchesWithAssistant } from "./actionBoardAssistant";

const activeProfile = { bundle: { provider: "anthropic", agent_settings: {} } };

beforeEach(() => {
  host.visit = 1;
  host.profile = null;
  host.saveProfileBundle.mockClear();
  host.newSession.mockClear();
  host.sendMessage.mockClear();
});

function plan() {
  return createActionPatchesWithAssistant({
    assistantMessages: [],
    assistantSessionId: null,
    filter: { project: "all" } as never,
    projects: [{ id: "p1", name: "Project One" }] as never,
    text: "Plan the release",
  });
}

describe("the planner's visit fence", () => {
  it("paused on A's profile read, it sends nothing to B", async () => {
    const pending = plan();
    await vi.waitFor(() => expect(host.profile).not.toBeNull());
    host.visit = 2;
    host.profile!(activeProfile);
    await expect(pending).rejects.toThrow(/switched runtime/);
    expect(host.saveProfileBundle).not.toHaveBeenCalled();
    expect(host.newSession).not.toHaveBeenCalled();
    expect(host.sendMessage).not.toHaveBeenCalled();
  });

  it("on the same visit, it writes the profile, opens a session and sends the prompt (positive control)", async () => {
    const pending = plan();
    await vi.waitFor(() => expect(host.profile).not.toBeNull());
    host.profile!(activeProfile);
    await vi.waitFor(() => expect(host.sendMessage).toHaveBeenCalledTimes(1));
    expect(host.saveProfileBundle).toHaveBeenCalledTimes(1);
    expect(host.newSession).toHaveBeenCalledTimes(1);
    void pending.catch(() => undefined);
  });
});

// Board successor 2 (Bravo 2026-11-24): the smaller path. The plan prompt
// carries no board columns (the column enrichment is omitted from this
// feature pin): it names the request, the filter, the date and the projects.
describe("the plan prompt", () => {
  it("carries no board columns", async () => {
    const pending = plan();
    await vi.waitFor(() => expect(host.profile).not.toBeNull());
    host.profile!(activeProfile);
    await vi.waitFor(() => expect(host.sendMessage).toHaveBeenCalledTimes(1));
    const prompt = JSON.parse(String((host.sendMessage.mock.calls[0] as unknown[])[0]));
    expect(prompt).not.toHaveProperty("boardColumns");
    expect(prompt.projects).toEqual([{ id: "p1", name: "Project One" }]);
    void pending.catch(() => undefined);
  });
});
