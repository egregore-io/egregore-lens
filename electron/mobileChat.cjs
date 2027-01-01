"use strict";

const liveChat = new Set(["live.agent_status", "live.agent_health", "live.piece",
  "live.turn_recorded", "live.question", "live.settled", "live.queue"]);
const recording = data => (data?.data ?? data)?.action === "recording_fallback_notice";
function chatSnapshot(snapshot) {
  if (!snapshot) return null;
  const inner = snapshot.data ?? snapshot;
  const { bootId, openTurns, recordedTurns, openTurnsTruncated } = inner;
  const fields = { bootId, openTurns, recordedTurns, openTurnsTruncated,
    channelHeads: Array.isArray(inner.channelHeads) ? inner.channelHeads.filter(recording) : [] };
  return snapshot.data ? { bootId: snapshot.bootId, data: fields } : fields;
}

function chatEvent(msg) {
  if (msg.type === "status" || msg.type === "gap") return msg;
  if (msg.type === "subscribed") return {
    type: msg.type, daemonBootId: msg.daemonBootId, cutoffSeq: msg.cutoffSeq,
    snapshot: chatSnapshot(msg.snapshot), replay: [],
  };
  if (msg.type !== "event") return;
  if (msg.event === "live.snapshot") return { ...msg, data: chatSnapshot(msg.data) };
  if (liveChat.has(msg.event) || (msg.event === "live.unread" && recording(msg.data))) return msg;
}

const text = value => typeof value === "string" && value.trim() && value.length <= 4096;
function readQuery(method, input) {
  if (method === "whoami") return { method, params: {} };
  // What waits for this chat's agent: without it a message stays "waiting" on the phone after it has gone out.
  if (method === "local.sessionQueue.read") {
    const { agentId, name, expectedSessionId } = input ?? {};
    return [agentId, name, expectedSessionId].every(text) ? { method, params: { agentId, name, expectedSessionId } } : undefined;
  }
  if (!text(input?.sessionId)) return;
  const { agentId, sessionId, limitTurns, before, blockId } = input;
  if (method === "session.history.block" && text(blockId)) return { method, params: { sessionId, blockId } };
  if (method === "session.history" && text(agentId) && Number.isInteger(limitTurns) &&
      limitTurns > 0 && limitTurns <= 80 && (before === undefined || text(before))) {
    return { method, params: { agentId, sessionId, limitTurns, before } };
  }
}

// Rebuild each command from its permitted fields. Resolve identity again on
// the desktop, including the session that was selected before the tap.
async function chatCommand(input, roster) {
  const { callId, method, params } = input ?? {};
  if (!text(callId) || callId !== callId.trim() || callId.length > 256 ||
      !["chat.prompt", "chat.stop", "agent.model"].includes(method)) return;
  const { agentId, expectedSessionId, name, turnId, model, effort, configId } = params ?? {};
  if (!text(agentId) || !text(expectedSessionId) || !text(name)) return;
  const target = { agentId, expectedSessionId, name };
  if (method === "agent.model") {
    if (!text(model)) return;
    target.model = model;
    if (text(effort)) target.effort = effort;
    if (text(configId)) target.configId = configId;
  } else {
    if (params.clientMessageId !== callId) return;
    target.clientMessageId = callId;
    if (method === "chat.prompt") {
      if (typeof params.text !== "string" || !params.text.trim()) return;
      target.text = params.text;
    } else {
      if (params.sessionId !== expectedSessionId || (turnId !== undefined && !text(turnId))) return;
      target.sessionId = expectedSessionId;
      if (turnId) target.turnId = turnId;
    }
  }
  const row = await localTarget(agentId, expectedSessionId, roster);
  if (row?.name === name) return { callId, method, params: target };
}

async function localTarget(agentId, expectedSessionId, roster) {
  if (!text(agentId) || !text(expectedSessionId)) return;
  const { agents } = await roster();
  const matches = agents.filter(row => row.agentId === agentId || row.sessionId === expectedSessionId);
  const row = matches[0];
  if (matches.length !== 1 || row.agentId !== agentId || row.sessionId !== expectedSessionId ||
      row.node || row.remoteName || row.remote || row.computer === "linked" ||
      row.kind === "human") return;
  return row;
}

function modelCatalog(raw, agentId, sessionId) {
  if (raw?.backend !== "acp" || raw.binding?.agentId !== agentId || raw.binding.sessionId !== sessionId) return;
  const { version, backend, revision, reason, session } = raw;
  const configOptions = (session?.configOptions ?? [])
    .filter(option => ["model", "thought_level"].includes(option?.category))
    .map(({ id, name, category, type, currentValue, options }) => ({
      id, name, category, type, currentValue,
      options: options?.map(({ value, name }) => ({ value, name })),
    }));
  const models = session?.models && {
    currentModelId: session.models.currentModelId,
    availableModels: session.models.availableModels?.map(({ modelId, name }) => ({ modelId, name })),
  };
  return { version, backend, revision, reason, binding: { agentId, sessionId, runtimeId: raw.binding.runtimeId },
    session: { configOptions, models }, methods: raw.methods?.filter(m => m === "session/set_config_option" || m === "session/set_model") };
}

// Rebuild an answer from its permitted fields.
function questionPayload({ method, runtimeId, outcome, action, content }) {
  if (method === "session/request_permission") {
    if (outcome?.outcome === "cancelled") return { method, runtimeId, outcome: { outcome: "cancelled" } };
    if (outcome?.outcome === "selected" && text(outcome.optionId)) {
      return { method, runtimeId, outcome: { outcome: "selected", optionId: outcome.optionId } };
    }
  } else if (method === "elicitation/create" && ["accept", "decline", "cancel"].includes(action)) {
    if (content === undefined) return { method, runtimeId, action };
    if (content && typeof content === "object" && !Array.isArray(content) && JSON.stringify(content).length <= 65536) {
      return { method, runtimeId, action, content };
    }
  }
}

// What an agent asks, on the owner's phone. An answer counts only for a question
// that is open right now, from an agent on this computer in the same session.
function phoneQuestions({ bind, Question, roster }) {
  const isCurrent = (binding, peer) => binding.current() && peer.current();
  return {
    async pending(peer) {
      const binding = await bind();
      const answer = await Question().pending(binding);
      if (answer.state !== "done" || !isCurrent(binding, peer)) throw new Error("Could not read what agents ask.");
      return answer.value.items;
    },
    async answer(input, peer) {
      const refused = reason => ({ state: "refused", reason });
      const { callId, requestId, agentId, sessionId, payload } = input ?? {};
      if (![callId, requestId, agentId, sessionId, payload?.runtimeId].every(text)) return refused("invalid");
      const reply = questionPayload(payload);
      if (!reply) return refused("invalid");
      if (!await localTarget(agentId, sessionId, () => roster(true))) return refused("not_local");
      const binding = await bind();
      const open = await Question().pending(binding);
      if (open.state !== "done" || !isCurrent(binding, peer)) return { state: "not_reached" };
      const row = open.value.items.find(item => item.requestId === requestId && item.sessionId === sessionId &&
        (item.agentId == null || item.agentId === agentId) &&
        item.method === reply.method && item.runtimeId === reply.runtimeId);
      if (!row) return refused("already_settled");
      // As in a window: only an offered option, and never one that grants a right for good.
      if (reply.outcome?.outcome === "selected" && !row.params?.options?.some(option =>
        option?.optionId === reply.outcome.optionId && option.kind !== "allow_always")) return refused("invalid");
      const { state, value, reason } = await new (Question())(binding, { requestId, sessionId }).answer(reply, { callId });
      return { state, value, reason };
    },
  };
}

module.exports = { chatEvent, readQuery, chatCommand, localTarget, modelCatalog, phoneQuestions };
