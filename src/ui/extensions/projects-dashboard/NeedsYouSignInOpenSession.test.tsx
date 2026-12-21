// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { openConversationAt } from "./NeedsYouBadge";
import type { NeedsYouItem } from "@/ui/extensions/host";

const openSurface = vi.hoisted(() => vi.fn(() => true));
vi.mock("@/plugin/registerManifestPlugins", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/plugin/registerManifestPlugins")>();
  return {
    ...real,
    requestPluginSurfaceOpen: openSurface,
  };
});

describe("sign_in Needs-you card opens agent session directly inside Lens (terminal-free)", () => {
  it("opens mode=session using metadata.sessionId and agentId when conversation payload is absent", () => {
    openSurface.mockClear();
    const item: NeedsYouItem = {
      id: "ny_signin_1",
      ref: "NY-1",
      type: "action",
      status: "open",
      project_id: "default",
      project_name: "Default",
      agent_id: "a_s_triage",
      agent_name: "Triage",
      reason: "Triage (claude · host@egregore.ai) needs sign-in",
      detail: "Agent: Triage · Account: host@egregore.ai",
      link: "",
      dedupe_key: "sign-in:claude:acc_work",
      version_key: "v1",
      created_at: 1_700_000_000,
      updated_at: 1_700_000_000,
      revision: 1,
      request_count: 1,
      resolved_at: null,
      resolved_by: null,
      resolution_reason: "",
      decision: null,
      conversation: null,
      action: {
        action_kind: "sign_in",
        command: null,
        cwd: null,
        sign_in_url: null,
        link: "",
      },
      metadata: {
        harness: "claude",
        agentName: "Triage",
        agentId: "a_s_triage",
        sessionId: "s_01234567000362983e6b3eff47989095",
        accountRef: "acc_work",
      },
    };

    const opened = openConversationAt(item);
    expect(opened).toBe(true);
    expect(openSurface).toHaveBeenCalledWith(
      "lens.nexus",
      "nexus-conversation",
      {
        mode: "session",
        target: "Triage",
        agentId: "a_s_triage",
        sessionId: "s_01234567000362983e6b3eff47989095",
      },
      "Triage",
    );
  });

  it("returns false for an account-only sign_in probe card with no active session or agent", () => {
    openSurface.mockClear();
    const accountOnlyItem: NeedsYouItem = {
      id: "ny_signin_acct_only",
      ref: "NY-2",
      type: "action",
      status: "open",
      project_id: "default",
      project_name: "Default",
      agent_id: "",
      agent_name: "",
      reason: "claude (acc_work) needs sign-in",
      detail: "Account: acc_work",
      link: "",
      dedupe_key: "sign-in:claude:acc_work",
      version_key: "v1",
      created_at: 1_700_000_000,
      updated_at: 1_700_000_000,
      revision: 1,
      request_count: 1,
      resolved_at: null,
      resolved_by: null,
      resolution_reason: "",
      decision: null,
      conversation: null,
      action: {
        action_kind: "sign_in",
        command: null,
        cwd: null,
        sign_in_url: null,
        link: "",
      },
      metadata: {
        harness: "claude",
        accountId: "acc_work",
        accountRef: "acc_work",
        sessionId: "",
      },
    };

    expect(openConversationAt(accountOnlyItem)).toBe(false);
    expect(openSurface).not.toHaveBeenCalled();
  });
});
