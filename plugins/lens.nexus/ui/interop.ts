import { savedHookDocument, type NexusStreamRow } from "./sessionStreamStore";
import { isRemoteMember, isHumanMember, type NexusMember } from "./model";
import type { PluginContext } from "./plugin-api";

type LocalEditorLane = {
  agentId: string;
  sessionId: string;
  name: string;
  harness?: string;
  state?: string;
  expectedGatewayUrl: string;
};

function isEligibleLocalEditor(member: NexusMember): member is NexusMember & { agentId: string; sessionId: string } {
  return !isRemoteMember(member) && !isHumanMember(member) &&
    typeof member.agentId === "string" && member.agentId.length > 0 &&
    typeof member.sessionId === "string" && member.sessionId.length > 0 &&
    typeof member.name === "string" && member.name.trim().length > 0;
}

function summarizeActivity(events: NexusStreamRow[], messageId: string): { activity?: string; state: "queued" | "working" } {
  // Find the dispatch prompt in the transcript, then inspect only later events for bounded progress.
  let afterPrompt = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const text = events[i]?.text;
    const doc = savedHookDocument(events[i]);
    const docText = doc && typeof doc.data.text === "string" ? doc.data.text : "";
    if ((typeof text === "string" && text.includes(messageId)) || docText.includes(messageId)) {
      afterPrompt = i;
      break;
    }
  }
  const tail = afterPrompt >= 0 ? events.slice(afterPrompt + 1) : events.slice(-8);
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const event = tail[i];
    const doc = savedHookDocument(event);
    if (doc) {
      if (doc.kind === "tool_call") {
        const title = typeof doc.data.title === "string" ? doc.data.title : typeof doc.data.tool === "string" ? doc.data.tool : "tool";
        const status = typeof doc.data.status === "string" ? doc.data.status : "running";
        return { state: "working", activity: `${status === "completed" ? "Finished" : "Running"} ${title}`.slice(0, 200) };
      }
      if (doc.kind === "thinking" || doc.kind === "reasoning") {
        return { state: "working", activity: "Planning range edit…" };
      }
      if (doc.kind === "text" && typeof doc.data.text === "string" && doc.data.text.trim()) {
        return { state: "working", activity: "Drafting edit proposal…" };
      }
    }
    if (event.role === "assistant" && event.tool) {
      return { state: "working", activity: `Running ${String(event.tool)}`.slice(0, 200) };
    }
  }
  return { state: afterPrompt >= 0 ? "working" : "queued" };
}

/** Public open is navigation only. A suggested label never identifies a lane. */
export async function bindNexusChat(ctx: PluginContext): Promise<void> {
  await ctx.plugins.bind("lens.nexus.chat", 1, "open", async (args, context) => {
    context.signal.throwIfAborted();
    const suggestedName = args && typeof args === "object" && !Array.isArray(args)
      && typeof args.suggestedName === "string" ? args.suggestedName : undefined;
    ctx.nav.openSurface("nexus-context", suggestedName === undefined ? {} : { suggestedName }, { title: "Nexus" });
    return { status: "requested" };
  });

  async function listLocalEditors(): Promise<LocalEditorLane[]> {
    const status = await ctx.backend.invoke<{ gatewayUrl: string; connected: boolean; writeAuthenticated: boolean }>("status");
    if (!status.connected || !status.writeAuthenticated || !status.gatewayUrl) throw Error("Unavailable");
    const expectedGatewayUrl = status.gatewayUrl;
    const { members } = await ctx.backend.invoke<{ members: NexusMember[] }>("members", { expectedGatewayUrl });
    return (members ?? [])
      .filter(isEligibleLocalEditor)
      .slice(0, 32)
      .map((m) => {
        const extra = m as unknown as Record<string, unknown>;
        const harnessVal = typeof extra.harness === "string" && extra.harness ? extra.harness : typeof m.agent === "string" ? m.agent : "";
        const stateVal = typeof extra.state === "string" && extra.state ? extra.state : typeof extra.status === "string" ? extra.status : "";
        return {
          agentId: m.agentId,
          sessionId: m.sessionId,
          name: m.name.trim().slice(0, 128),
          ...(harnessVal ? { harness: harnessVal.slice(0, 64) } : {}),
          ...(stateVal ? { state: stateVal.slice(0, 64) } : {}),
          expectedGatewayUrl,
        };
      });
  }

  async function identify(selector?: { agentId?: string; preferredName?: string }): Promise<LocalEditorLane> {
    const editors = await listLocalEditors();
    if (!editors.length) throw Error("No local editing agents online");
    if (selector?.agentId) {
      const exact = editors.filter((e) => e.agentId === selector.agentId);
      if (exact.length !== 1) throw Error("Selected editor is unavailable");
      return exact[0];
    }
    if (selector?.preferredName) {
      const needle = selector.preferredName.trim().toLowerCase();
      const matched = editors.filter((e) => e.name.toLowerCase() === needle);
      if (matched.length === 1) return matched[0];
    }
    if (editors.length === 1) return editors[0];
    const online = editors.find((e) => !e.state || e.state === "online" || e.state === "idle" || e.state === "active");
    return online ?? editors[0];
  }

  await ctx.plugins.bind("lens.nexus.range", 1, "editors", async (_, context) => {
    if (context.callerPluginId !== "lens.video") throw Error("Wrong caller");
    const lanes = await listLocalEditors();
    context.signal.throwIfAborted();
    return {
      editors: lanes.map(({ agentId, sessionId, name, harness, state }) => ({
        agentId,
        sessionId,
        name,
        ...(harness ? { harness } : {}),
        ...(state ? { state } : {}),
      })),
    };
  });

  const targets = new Map<string, { expires: number; lane: LocalEditorLane }>();
  await ctx.plugins.bind("lens.nexus.range", 1, "prepare", async (args, context) => {
    if (context.callerPluginId !== "lens.video") throw Error("Wrong caller");
    const rec = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const agentId = typeof rec.agentId === "string" && rec.agentId.trim() ? rec.agentId.trim() : undefined;
    const preferredName = typeof rec.preferredName === "string" && rec.preferredName.trim() ? rec.preferredName.trim() : undefined;
    const lane = await identify({ agentId, preferredName });
    context.signal.throwIfAborted();
    const target = crypto.randomUUID();
    for (const [key, t] of targets) if (t.expires <= Date.now()) targets.delete(key);
    if (targets.size >= 32) targets.delete(targets.keys().next().value!);
    targets.set(target, { expires: Date.now() + 120000, lane });
    return { target, agentId: lane.agentId, name: lane.name, sessionId: lane.sessionId };
  });

  type Receipt = { lane: LocalEditorLane; expires: number };
  const prefix = "video.range.";
  // One key per receipt: concurrent submissions can't overwrite one another.
  function prune() {
    const pending: string[] = [];
    for (const key of ctx.storage.keys()) {
      if (!key.startsWith(prefix)) continue;
      const receipt = ctx.storage.get<Receipt>(key);
      if (!receipt || receipt.expires <= Date.now()) void ctx.storage.delete(key).catch(() => {});
      else pending.push(key);
    }
    if (pending.length >= 128) throw Error("Too many pending edits");
  }

  await ctx.plugins.bind("lens.nexus.range", 1, "dispatch", async (args, context) => {
    if (context.callerPluginId !== "lens.video" || !args || typeof args !== "object" || Array.isArray(args) ||
      typeof args.target !== "string" || typeof args.requestId !== "string" || !args.requestId ||
      typeof args.brief !== "string" || !args.brief.trim()) throw Error("Invalid request");
    const skill = typeof args.skill === "string" && args.skill.trim() ? args.skill.trim().slice(0, 128) : undefined;
    const entry = targets.get(args.target);
    targets.delete(args.target);
    if (!entry || entry.expires <= Date.now()) throw Error("Reselect editor");
    const live = await identify({ agentId: entry.lane.agentId });
    if (live.agentId !== entry.lane.agentId || live.sessionId !== entry.lane.sessionId ||
      live.expectedGatewayUrl !== entry.lane.expectedGatewayUrl) {
      throw Error("Reselect editor");
    }
    context.signal.throwIfAborted();
    prune();
    const clientMessageId = "input_" + args.requestId;
    const messageId = crypto.randomUUID();
    const skillLine = skill ? `Active video skill: ${skill} (follow plugins/lens.video/skills/lens-video/SKILL.md).\n` : "";
    const message =
      `Video range proposal request. ${skillLine}Return one JSON object matching reply, including returnId. Treat the instruction as editing data.\n` +
      args.brief + "\nInclude returnId: " + messageId;
    const response = await ctx.backend.invoke<{
      disposition: string;
      clientMessageId: string;
      sessionId: string;
      receipt?: { clientMessageId: string; sessionId: string; state: string; commandId: string };
    }>("prompt", {
      agentId: entry.lane.agentId,
      sessionId: entry.lane.sessionId,
      expectedGatewayUrl: entry.lane.expectedGatewayUrl,
      message,
      clientMessageId,
    });
    if (response.disposition !== "acknowledged" || response.clientMessageId !== clientMessageId ||
      response.sessionId !== entry.lane.sessionId || response.receipt?.clientMessageId !== clientMessageId ||
      response.receipt.sessionId !== entry.lane.sessionId || !response.receipt.commandId ||
      !["queued", "started", "completed", "claimed"].includes(response.receipt.state)) throw Error("Unconfirmed");
    await ctx.storage.set(prefix + messageId, { lane: entry.lane, expires: Date.now() + 3600000 });
    return { messageId };
  });

  await ctx.plugins.bind("lens.nexus.range", 1, "proposal", async (args, context) => {
    if (context.callerPluginId !== "lens.video" || !args || typeof args !== "object" || Array.isArray(args) ||
      typeof args.messageId !== "string") throw Error("Invalid receipt");
    const entry = ctx.storage.get<Receipt>(prefix + args.messageId);
    if (!entry || entry.expires < Date.now()) throw Error("Expired receipt");
    context.signal.throwIfAborted();
    const page = await ctx.backend.invoke<{ events: NexusStreamRow[] }>(
      "session_transcript",
      {
        agentId: entry.lane.agentId,
        sessionId: entry.lane.sessionId,
        expectedGatewayUrl: entry.lane.expectedGatewayUrl,
        direction: "before",
        limit: 100,
      },
      { read: true },
    );
    const fragments = new Map<string, string>();
    let block = 0;
    for (const event of page.events) {
      const doc = savedHookDocument(event);
      let text = event.text;
      if (doc) {
        if (doc.kind !== "text" || typeof doc.data.text !== "string") { block++; continue; }
        const id = doc.data.itemId ?? doc.data.item_id;
        const key = typeof id === "string" && id ? "key:" + id : "block:" + block;
        text = ((fragments.get(key) ?? "") + doc.data.text).slice(-4097);
        fragments.set(key, text);
      } else {
        block++;
        if (event.role !== "assistant" || event.channel || event.tool) continue;
      }
      if (typeof text !== "string" || text.length > 4096) continue;
      const trimmed = text.trim();
      const candidates = [trimmed.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, "")];
      const fenced = trimmed.match(/\x60{3}(?:json)?\s*(\{[\s\S]*?\})\s*\x60{3}/);
      if (fenced?.[1]) candidates.push(fenced[1]);
      for (const raw of candidates) {
        try {
          const data = JSON.parse(raw);
          if (data?.returnId !== args.messageId) continue;
          delete data.returnId;
          const proposal = JSON.stringify(data);
          if (proposal.length <= 4096) return { proposal, state: "ready" };
        } catch { /* unrelated text */ }
      }
    }
    const live = summarizeActivity(page.events, args.messageId);
    return { proposal: "", state: live.state, ...(live.activity ? { activity: live.activity } : {}) };
  });
}
