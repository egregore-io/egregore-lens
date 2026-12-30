"use strict";

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sourceUrlOf(status) {
  if (!status || typeof status !== "object") return null;
  return asNonEmptyString(status.gatewayUrl) ?? asNonEmptyString(status.offlineGatewayUrl);
}

/**
 * Prove that the active Nexus source (and optional caller selector) targets THIS computer's
 * local daemon rather than a remote Gateway or a loopback SSH tunnel to a remote Gateway.
 * Absent selectors and loopback URLs are never trusted on their own: Gateway-connected sources
 * require matching non-empty local daemon and status node IDs.
 */
function isProvenLocalSource(status, localNodeId, expectedGatewayUrl) {
  if (!status || typeof status !== "object") return false;
  const daemonNode = asNonEmptyString(localNodeId);
  const statusNode = asNonEmptyString(status.nodeId);
  if (daemonNode && statusNode && daemonNode !== statusNode) {
    return false;
  }
  const selected = sourceUrlOf(status);
  const localGw = asNonEmptyString(status.localGatewayUrl);
  const expected = asNonEmptyString(expectedGatewayUrl);
  if (
    expected &&
    expected !== "bridge://local" &&
    expected !== selected &&
    expected !== localGw
  ) {
    return false;
  }
  if (status.recordingMode === "bridge" || selected === "bridge://local") {
    return (
      !expected ||
      expected === "bridge://local" ||
      (Boolean(localGw) && expected === localGw)
    );
  }
  if (
    status.configured === false &&
    status.connected === false &&
    !selected &&
    !statusNode
  ) {
    return !expected || expected === "bridge://local";
  }
  if (!daemonNode || !statusNode || daemonNode !== statusNode) {
    return false;
  }
  if (expected && expected !== "bridge://local" && expected !== selected) {
    return false;
  }
  return true;
}

function createBoardNoticeHost({ hostBinding, objects, activeSource }) {
  async function requireProvenLocalBinding(expectedGatewayUrl) {
    const status = typeof activeSource === "function" ? await activeSource() : null;
    const binding = await hostBinding();
    if (!isProvenLocalSource(status, binding?.nodeId, expectedGatewayUrl)) {
      throw new Error("active Nexus source is not this local daemon");
    }
    return { binding, status };
  }

  async function resolveRecipient(args = {}) {
    const recipient = asNonEmptyString(args?.recipient);
    if (!recipient) return { agentId: null, name: null };
    const { binding } = await requireProvenLocalBinding(args?.expectedGatewayUrl);
    const { Agent } = await objects();
    const answer = await Agent.list(binding);
    if (answer.state !== "done") {
      throw new Error(
        (answer.state === "refused" && answer.reason) || "Local Nexus roster unavailable",
      );
    }
    const found = answer.value.agents.find(
      (agent) => agent && (agent.agentId === recipient || agent.name === recipient),
    );
    return {
      agentId: found?.agentId ?? null,
      name: found?.name ?? null,
    };
  }

  async function reconcileNotice(args = {}) {
    const agentId = asNonEmptyString(args?.agentId);
    const idempotencyKey = asNonEmptyString(args?.idempotencyKey);
    if (!agentId || !idempotencyKey) {
      return { status: "not_found" };
    }
    let binding;
    let Message;
    try {
      ({ binding } = await requireProvenLocalBinding(args?.expectedGatewayUrl));
      ({ Message } = await objects());
    } catch {
      return { status: "not_found" };
    }
    const answer = await Message.dmHistory(binding, agentId, { agentId, limit: 25 });
    if (answer.state !== "done") {
      return { status: "not_found" };
    }
    const match = answer.value.items.find((item) => {
      if (!item || typeof item !== "object") return false;
      if (item.clientMessageId === idempotencyKey) return true;
      const meta = item.metadata && typeof item.metadata === "object" ? item.metadata : null;
      return Boolean(
        meta &&
          (meta.idempotencyKey === idempotencyKey || meta.clientMessageId === idempotencyKey),
      );
    });
    if (match && asNonEmptyString(match.messageId)) {
      return { status: "delivered", messageId: match.messageId };
    }
    return { status: "not_found" };
  }

  async function deliverNotice(args = {}) {
    const agentId = asNonEmptyString(args?.agentId);
    const body =
      typeof args?.body === "string"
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
      ({ binding } = await requireProvenLocalBinding(args?.expectedGatewayUrl));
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
        reason: "Local Nexus was not reached; nothing was sent",
      };
    }
    return {
      status: "unknown",
      reason: "Could not confirm notification delivery",
    };
  }

  return { resolveRecipient, reconcileNotice, deliverNotice };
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
    if (action === "reconcileNotice") {
      const result = await host.reconcileNotice(args);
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

async function readLocalMessageCommand(command, payload, readLocal, objects, activeSource) {
  const expectedGatewayUrl = asNonEmptyString(payload?.expectedGatewayUrl);
  const expectedGen = asNonEmptyString(payload?.expectedSourceGeneration);
  const startStatus = typeof activeSource === "function" ? await activeSource() : null;
  if (!startStatus || typeof startStatus !== "object") {
    return { handled: false };
  }
  const startGen = asNonEmptyString(startStatus.sourceGeneration);
  if (expectedGen && startGen && expectedGen !== startGen) {
    throw new Error("Gateway source generation changed before read");
  }
  const startUrl = sourceUrlOf(startStatus);

  let routedLocal = false;
  const value = await readLocal(async (binding) => {
    if (!isProvenLocalSource(startStatus, binding?.nodeId, expectedGatewayUrl)) {
      return undefined;
    }
    routedLocal = true;
    const { Message } = await objects();
    let result;
    if (command === "nexus.dm_history") {
      const peer = asNonEmptyString(payload?.name) ?? asNonEmptyString(payload?.peer);
      if (!peer) throw new Error("dm_history requires peer name");
      const answer = await Message.dmHistory(binding, peer, {
        ...(asNonEmptyString(payload?.agentId) ? { agentId: asNonEmptyString(payload.agentId) } : {}),
        ...(asNonEmptyString(payload?.me) ? { me: asNonEmptyString(payload.me) } : {}),
        ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
        ...(asNonEmptyString(payload?.before) ? { before: asNonEmptyString(payload.before) } : {}),
        ...(asNonEmptyString(payload?.after) ? { after: asNonEmptyString(payload.after) } : {}),
      });
      if (answer.state !== "done") {
        throw new Error(
          (answer.state === "refused" && answer.reason) || `Local DM history failed (${answer.state})`,
        );
      }
      result = {
        entries: answer.value.items,
        hasMore: answer.value.hasMore,
        nextBefore: answer.value.nextBefore ?? null,
        nextAfter: answer.value.nextAfter ?? null,
        peer: answer.value.peer ?? peer,
        peerAgentId: answer.value.peerAgentId ?? null,
      };
    } else if (command === "nexus.dm_recency") {
      const requestedNames = Array.isArray(payload?.names)
        ? payload.names.filter((n) => typeof n === "string" && n.trim())
        : null;
      const answer = await Message.dmRecency(binding, {
        ...(asNonEmptyString(payload?.me) ? { me: asNonEmptyString(payload.me) } : {}),
        ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
      });
      if (answer.state !== "done") {
        throw new Error(
          (answer.state === "refused" && answer.reason) || `Local DM recency failed (${answer.state})`,
        );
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
      result = {
        gatewayUrl: expectedGatewayUrl || startUrl || "bridge://local",
        times,
      };
    } else if (command === "nexus.read_message") {
      const id = asNonEmptyString(payload?.id);
      if (!id) throw new Error("read_message requires message id");
      const answer = await new Message(binding, { messageId: id }).read();
      if (answer.state === "refused" && /not found/i.test(answer.reason || "")) {
        result = null;
      } else if (answer.state !== "done") {
        throw new Error(
          (answer.state === "refused" && answer.reason) || `Local message read failed (${answer.state})`,
        );
      } else {
        result = answer.value;
      }
    } else if (command === "nexus.search") {
      const query = asNonEmptyString(payload?.query);
      if (!query) {
        result = { hits: [] };
      } else {
        const answer = await Message.search(binding, query, {
          ...(typeof payload?.limit === "number" && payload.limit > 0 ? { limit: payload.limit } : {}),
          ...(asNonEmptyString(payload?.thread) ? { thread: asNonEmptyString(payload.thread) } : {}),
          ...(asNonEmptyString(payload?.topic) ? { topic: asNonEmptyString(payload.topic) } : {}),
          ...(asNonEmptyString(payload?.with) ? { with: asNonEmptyString(payload.with) } : {}),
        });
        if (answer.state !== "done") {
          throw new Error(
            (answer.state === "refused" && answer.reason) ||
              `Local message search failed (${answer.state})`,
          );
        }
        result = { hits: answer.value.hits };
      }
    } else {
      routedLocal = false;
      return undefined;
    }

    const endStatus = typeof activeSource === "function" ? await activeSource() : null;
    const endGen = asNonEmptyString(endStatus?.sourceGeneration);
    if (
      !isProvenLocalSource(endStatus, binding?.nodeId, expectedGatewayUrl) ||
      sourceUrlOf(endStatus) !== startUrl ||
      (startGen && endGen !== startGen) ||
      (expectedGen && endGen && expectedGen !== endGen)
    ) {
      throw new Error("Local Nexus source changed during read");
    }
    return result;
  });

  if (!routedLocal) return { handled: false };
  return { handled: true, value };
}

module.exports = {
  answerBoardNotice,
  createBoardNoticeHost,
  isProvenLocalSource,
  readLocalMessageCommand,
};
