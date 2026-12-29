// The window of the left rail, with something that needs the person, a chat to look into and allowances. All made up.
import { buildLeftRailFixture, GATEWAY } from "./left-rail/data.mjs";

const MINUTE = 60_000;

export function buildEaseOfAccessFixture({ needs = true, allowance = true } = {}) {
  const now = Date.now();
  const base = buildLeftRailFixture();
  const [, ada, bruno, cleo] = base.members;
  const ask = {
    id: "dec_1", ref: "D-12", project_id: "proj_1", track_id: null, title: "What should the garden page be called?",
    context: "Bruno is building it now. The name stands in the list and on the tab. Until it goes in, it is easy to change.", area: "names",
    options: [
      { key: "a", label: "Garden", description: "Everybody understands it, and the tab has that name already" },
      { key: "b", label: "Beds", description: "Shorter, but one has to learn what it means" },
      { key: "c", label: "Plants", description: "Leaves out the paths and the wall" },
    ],
    recommended_key: "a", recommendation: "", state: "open", origin: "agent", asked_by: { type: "agent", id: ada.agentId, label: ada.name },
    asker: { kind: "agent", id: ada.agentId }, linked_ticket_id: "item_2", answer: null, revision: 1, created_at: now - 34 * MINUTE, updated_at: now - 34 * MINUTE, decided_at: null,
  };
  const entry = (id, type, extra) => ({
    id, ref: id, type, status: "open", project_id: "proj_1", project_name: "Atlas", agent_id: ada.agentId, agent_name: ada.name, reason: "", detail: "", link: "",
    dedupe_key: id, version_key: "", created_at: now - 34 * MINUTE, updated_at: now, revision: 1, request_count: 1, resolved_at: null, resolved_by: null, resolution_reason: "",
    decision: null, conversation: null, action: null, metadata: {}, ...extra,
  });
  let open = needs ? [
    entry("need_1", "decision", { reason: ask.title, decision: { ...ask } }),
    entry("need_2", "action", {
      agent_id: cleo.agentId, agent_name: cleo.name, reason: "Install the new watering plan", detail: "The beds stay wet over the weekend, and nothing drips on the path.",
      created_at: now - 9 * 60 * MINUTE, action: { action_kind: "command", command: "garden install --plan summer", cwd: "~/garden", sign_in_url: null, link: "" },
    }),
    entry("need_3", "conversation", {
      agent_id: bruno.agentId, agent_name: bruno.name, reason: "Which wall comes first, the one at the road or the one at the house?", created_at: now - 27 * MINUTE,
      conversation: { agent_id: bruno.agentId, agent_name: bruno.name, session_id: bruno.sessionId, message_id: "said_2_9", link: "", gateway_url: GATEWAY, ask_user: null, ask_user_set_id: null },
    }),
  ] : [];
  const lines = [
    ["operator", "Please begin with the garden page."], ["agent", "I read the old page first. Three beds have no name."], ["operator", "Leave those out for now."],
    ["agent", "Done. The page shows the beds, the wall and the paths."], ["operator", "Good. And the colours?"], ["agent", "They come from the theme, nothing of its own."],
    ["operator", "Show me when the wall is in."], ["agent", "The wall is in. Each bed stands at the side it belongs to."],
    ["agent", "Which wall comes first, the one at the road or the one at the house? Both are drawn. The first one decides where the path begins."],
    ["agent", "While I wait I go on with the watering plan."],
  ];
  const events = (member) => lines.map(([role, text], at) => ({
    id: `row_${member.agentId}_${at}`, role, author: role === "operator" ? base.operator : member.name, text, when: now - (60 - at * 4) * MINUTE,
    messageId: `said_${member.agentId.slice(2)}_${at + 1}`, occurrenceId: `occ_${member.agentId}_${at}`, settled: true, ...(role === "agent" && { turnEnded: true }),
    evidence: {
      binding: { gateway: GATEWAY, agentId: member.agentId, sessionId: member.sessionId }, recordingId: `rec_${member.sessionId}`,
      nativeVersion: { fileIdentity: `root_${member.sessionId}`, branchId: "main", revision: at + 1 },
      entry: { revision: at + 1, ordinal: 0, branch_id: "main", record: { schema: "nexus.recording.hook.v1", payload: { event: {
        occurrenceId: `occ_${member.agentId}_${at}`,
        document: role === "operator"
          ? { kind: "user_input", data: { text } }
          : { kind: "text", data: { itemId: `said_${member.agentId.slice(2)}_${at + 1}`, text } },
      } } } },
    },
  }));
  const said = [];
  return {
    ...base, said,
    reply(command, args) {
      const member = base.members.find(({ sessionId }) => sessionId && sessionId === args.sessionId) ?? ada;
      switch (command) {
        case "projects.needs_you_list": return { items: open, counts: { total: open.length, decision: open.filter(({ type }) => type === "decision").length, conversation: 1, action: 1 }, has_more: false, limit: 50 };
        case "projects.needs_you_resolve":
          open = open.filter(({ id }) => id !== args.id);
          return { cleared: true, item: null, verification: { status: "verified", detail: "The plan is there", checker: "command", checked_at: now }, agent_notified: true, agent_notify_error: null };
        case "board.decisions_list": case "action_decisions_list": case "projects.action_decisions_list": {
          const here = open.some(({ id }) => id === "need_1") && args.state !== "decided";
          return { decisions: here ? [ask] : [], counts: { open: here ? 1 : 0, decided: here ? 0 : 1, withdrawn: 0 }, next_cursor: null, has_more: false };
        }
        case "projects.action_decision_answer": case "action_decision_answer": case "board.decision_answer":
          open = open.filter(({ id }) => id !== "need_1");
          return { status: "ok", decision: { ...ask, state: "decided", revision: 2, decided_at: now } };
        case "nexus.status": return { ...base.reply(command, args), recordingMode: "gateway" };
        case "nexus.dm_recency": return { times: { [bruno.name]: now - 5 * MINUTE, [ada.name]: now - 9 * MINUTE, [cleo.name]: now - 30 * MINUTE } };
        case "nexus.session_transcript": case "nexus.session_transcript_cached":
          return { mode: "replace", events: events(member), head: { root_id: `root_${member.sessionId}`, revision: lines.length }, cursors: {}, has_before: false, has_after: false, recording_warning: null };
        case "nexus.observe_tail": return { live: true, activityLive: true, turnActive: member === ada, tailRevision: "tail_1", events: [] };
        case "nexus.queue_snapshot": return { sessionId: args.sessionId ?? "", agentId: args.agentId ?? "", sourceGeneration: "gen-1", turnActive: member === ada, seq: 1, revision: 1, commands: [] };
        case "nexus.hook_requests_global": return { requests: [] };
        case "nexus.submission_recovery": return { sessionId: args.sessionId ?? "", entries: [], dismissed: [] };
        case "nexus.commands": return { skills: [], recents: [] };
        case "usage.dashboard": case "usage.refresh_dashboard":
          return { warn: 40, alert: 15, accounts: allowance ? [{
            provider: "claude", slot: 1, label: null, enabled: true, connected: true, account_version: "1", stale: false, auth_state: "ok",
            windows: [{ key: "week", label: "Week", weekly: true, percent_left: 8, remaining_amount: null, resets_at: Math.floor(now / 1000) + 90_000 }],
            observed_at: Math.floor(now / 1000), next_check_at: null, plan: null, reset_credits: null, history: [],
          }] : [] };
        default:
          if (/session_(send|prompt)|send_session/.test(command)) said.push({ command, args });
          return base.reply(command, args);
      }
    },
  };
}
