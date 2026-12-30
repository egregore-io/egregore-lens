"use strict";

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isLocalGatewayUrl(raw) {
  const trimmed = asNonEmptyString(raw);
  if (!trimmed || trimmed === "bridge://local") return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function createBoardNoticeHost({ hostBinding, objects }) {
  async function resolveRecipient(args = {}) {
    const recipient = asNonEmptyString(args?.recipient);
    if (!recipient) return { agentId: null, name: null };
    const binding = await hostBinding();
    const { Agent } = await objects();
    const answer = await Agent.list(binding);
    if (answer.state !== "done") {
      throw new Error(answer.reason || "Local Nexus roster unavailable");
    }
    const found = answer.value.agents.find(
      (agent) => agent && (agent.agentId === recipient || agent.name === recipient),
    );
    return {
      agentId: found?.agentId ?? null,
      name: found?.name ?? null,
    };
  }

  async function deliverNotice(args = {}) {
    const expectedGatewayUrl = asNonEmptyString(args?.expectedGatewayUrl);
    if (expectedGatewayUrl && !isLocalGatewayUrl(expectedGatewayUrl)) {
      return {
        status: "refused",
        reason: "the agent is linked on another Gateway; nothing was sent",
      };
    }
    const agentId = asNonEmptyString(args?.agentId);
    const body = typeof args?.body === "string"
      ? args.body
      : typeof args?.message === "string"
        ? args.message
        : "";
    const idempotencyKey = asNonEmptyString(args?.idempotencyKey);
    if (!agentId || !body.trim() || !idempotencyKey) {
      return {
        status: "refused",
        reason: "Board notification requires agentId, body, and idempotencyKey; nothing was sent",
      };
    }
    let binding;
    let Message;
    try {
      binding = await hostBinding();
      ({ Message } = await objects());
    } catch (error) {
      return {
        status: "refused",
        reason: `${error instanceof Error ? error.message : "Local Nexus is unavailable"}; nothing was sent`,
      };
    }
    const answer = await Message.notifyBoard(binding, {
      agentId,
      body,
      idempotencyKey,
    });
    if (answer.state === "done") {
      return {
        status: "accepted",
        messageId: answer.value.messageId,
      };
    }
    if (answer.state === "refused") {
      return {
        status: "refused",
        reason: answer.reason || "Notification refused by local Nexus",
      };
    }
    if (answer.state === "not_reached") {
      return {
        status: "refused",
        reason: answer.reason || "Local Nexus was not reached; nothing was sent",
      };
    }
    return {
      status: "unknown",
      reason: answer.reason || "Could not confirm notification delivery",
    };
  }

  return { resolveRecipient, deliverNotice };
}

/** Private stdio frame from Python's Action Board delivery path. Always answers, never throws. */
async function answerBoardNotice(message, host) {
  const id = message?.id;
  const action = message?.action;
  const args = message?.args;
  const refused = (kind, text) => ({
    type: "boardNoticeResult",
    id,
    ok: false,
    error: { kind, message: text },
  });
  if (typeof id !== "string" || !id || !args || typeof args !== "object" || Array.isArray(args)) {
    return refused("invalid_request", "Invalid board notice request");
  }
  try {
    if (action === "resolveRecipient") {
      const result = await host.resolveRecipient(args);
      return { type: "boardNoticeResult", id, ok: true, result };
    }
    if (action === "deliverNotice") {
      const result = await host.deliverNotice(args);
      return { type: "boardNoticeResult", id, ok: true, result };
    }
    return refused("invalid_request", `Unsupported board notice action: ${String(action)}`);
  } catch (error) {
    return refused(
      "unavailable",
      error instanceof Error && error.message ? error.message : "Board notice host failed",
    );
  }
}

async function readLocalMessageCommand(command, payload, readLocal, objects) {
  const expectedGatewayUrl = asNonEmptyString(payload?.expectedGatewayUrl);
  if (expectedGatewayUrl && !isLocalGatewayUrl(expectedGatewayUrl)) {
    return { handled: false };
  }
  if (command === "nexus.dm_history") {
    const peer = asNonEmptyString(payload?.name) ?? asNonEmptyString(payload?.peer);
    if (!peer) throw new Error("dm_history requires peer name");
    const value = await readLocal(async (binding) => {
      const { Message } = await objects();
      const answer = await Message.dmHistory(binding, peer, {
        ...(asNonEmptyString(payload?.agentId) ? { agentId: asNonEmptyString(payload.agentId) } : {}),
        ...(asNonEmptyString(payload?.me) ? { me: asNonEmptyString(payload.me) } : {}),
        ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
        ...(asNonEmptyString(payload?.before) ? { before: asNonEmptyString(payload.before) } : {}),
        ...(asNonEmptyString(payload?.after) ? { after: asNonEmptyString(payload.after) } : {}),
      });
      if (answer.state !== "done") {
        throw new Error(answer.reason || `Local DM history failed (${answer.state})`);
      }
      return {
        entries: answer.value.items,
        hasMore: answer.value.hasMore,
        nextBefore: answer.value.nextBefore ?? null,
        nextAfter: answer.value.nextAfter ?? null,
        peer: answer.value.peer ?? peer,
        peerAgentId: answer.value.peerAgentId ?? null,
      };
    });
    return { handled: true, value };
  }
  if (command === "nexus.dm_recency") {
    const requestedNames = Array.isArray(payload?.names)
      ? payload.names.filter((n) => typeof n === "string" && n.trim())
      : null;
    const value = await readLocal(async (binding) => {
      const { Message } = await objects();
      const answer = await Message.dmRecency(binding, {
        ...(asNonEmptyString(payload?.me) ? { me: asNonEmptyString(payload.me) } : {}),
        ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
      });
      if (answer.state !== "done") {
        throw new Error(answer.reason || `Local DM recency failed (${answer.state})`);
      }
      const allowed = requestedNames ? new Set(requestedNames) : null;
      const times = {};
      for (const peer of answer.value.peers) {
        if (!allowed || allowed.has(peer.name)) {
          if (times[peer.name] === undefined || peer.when > times[peer.name]) {
            times[peer.name] = peer.when;
          }
        }
      }
      return {
        gatewayUrl: expectedGatewayUrl || "bridge://local",
        times,
      };
    });
    return { handled: true, value };
  }
  if (command === "nexus.read_message") {
    const id = asNonEmptyString(payload?.id);
    if (!id) throw new Error("read_message requires message id");
    const value = await readLocal(async (binding) => {
      const { Message } = await objects();
      const answer = await new Message(binding, { messageId: id }).read();
      if (answer.state === "refused" && /not found/i.test(answer.reason || "")) {
        return null;
      }
      if (answer.state !== "done") {
        throw new Error(answer.reason || `Local message read failed (${answer.state})`);
      }
      return answer.value;
    });
    return { handled: true, value };
  }
  if (command === "nexus.search") {
    const query = asNonEmptyString(payload?.query);
    if (!query) return { handled: true, value: { hits: [] } };
    const value = await readLocal(async (binding) => {
      const { Message } = await objects();
      const answer = await Message.search(binding, query, {
        ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
        ...(asNonEmptyString(payload?.thread) ? { thread: asNonEmptyString(payload.thread) } : {}),
        ...(asNonEmptyString(payload?.topic) ? { topic: asNonEmptyString(payload.topic) } : {}),
        ...(asNonEmptyString(payload?.with) ? { with: asNonEmptyString(payload.with) } : {}),
      });
      if (answer.state !== "done") {
        throw new Error(answer.reason || `Local message search failed (${answer.state})`);
      }
      return { hits: answer.value.hits };
    });
    return { handled: true, value };
  }
  return { handled: false };
}

module.exports = {
  answerBoardNotice,
  createBoardNoticeHost,
  isLocalGatewayUrl,
  readLocalMessageCommand,
};
