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

function sourceGenerationOf(status) {
  if (!status || typeof status !== "object") return null;
  return asNonEmptyString(status.sourceGeneration);
}

function sameSourceFence(startStatus, endStatus, localNodeId, expectedGatewayUrl, expectedGen) {
  if (!isProvenLocalSource(startStatus, localNodeId, expectedGatewayUrl)) return false;
  if (!isProvenLocalSource(endStatus, localNodeId, expectedGatewayUrl)) return false;
  const startUrl = sourceUrlOf(startStatus);
  const endUrl = sourceUrlOf(endStatus);
  if (endUrl !== startUrl) return false;
  const startGen = sourceGenerationOf(startStatus);
  const endGen = sourceGenerationOf(endStatus);
  if (startGen !== endGen) return false;
  if (expectedGen && endGen && expectedGen !== endGen) return false;
  return true;
}

function createBoardNoticeHost({ hostBinding, objects, activeSource, commandStatus }) {
  async function requireProvenLocalBinding(expectedGatewayUrl, expectedSourceGeneration) {
    const expectedGen = asNonEmptyString(expectedSourceGeneration);
    const startStatus = typeof activeSource === "function" ? await activeSource() : null;
    if (!startStatus || typeof startStatus !== "object") {
      throw new Error("active Nexus source is unavailable");
    }
    const startGen = sourceGenerationOf(startStatus);
    if (expectedGen && startGen && expectedGen !== startGen) {
      throw new Error("active Nexus source generation changed");
    }
    const binding = await hostBinding();
    const loadedObjects = await objects();
    // Re-check current source and generation AFTER all awaits, immediately before dispatch.
    const preDispatchStatus = typeof activeSource === "function" ? await activeSource() : null;
    if (
      !sameSourceFence(
        startStatus,
        preDispatchStatus,
        binding?.nodeId,
        expectedGatewayUrl,
        expectedGen,
      )
    ) {
      throw new Error("active Nexus source changed or is not this local daemon");
    }
    const assertStillCurrent = async () => {
      const postStatus = typeof activeSource === "function" ? await activeSource() : null;
      if (
        !sameSourceFence(
          startStatus,
          postStatus,
          binding?.nodeId,
          expectedGatewayUrl,
          expectedGen,
        )
      ) {
        throw new Error("active Nexus source changed during operation");
      }
    };
    return { binding, loadedObjects, assertStillCurrent };
  }

  async function resolveRecipient(args = {}) {
    const recipient = asNonEmptyString(args?.recipient);
    if (!recipient) return { agentId: null, name: null };
    const { binding, loadedObjects, assertStillCurrent } = await requireProvenLocalBinding(
      args?.expectedGatewayUrl,
      args?.expectedSourceGeneration,
    );
    const { Agent } = loadedObjects;
    const answer = await Agent.list(binding);
    await assertStillCurrent();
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

  /**
   * Authoritatively reconcile an uncertain durable board notification against Nexus's
   * `command_intents` ledger via `live.command.status`. Never inspects DM history (normal
   * notifications do not expose their idempotency key in DM metadata, and unrelated DMs
   * must never settle a board notice). Returns:
   * - `{ status: "delivered", messageId, commandId }` when `command_intents` confirms `done`
   * - `{ status: "not_sent" }` only when the daemon authoritatively reports `found === false`
   * - `{ status: "inconclusive", reason }` whenever status lookup is unavailable, still running,
   *   non-command (e.g. unrelated operator DM), or the source changed — caller retains `uncertain`.
   */
  async function reconcileNotice(args = {}) {
    const agentId = asNonEmptyString(args?.agentId);
    const idempotencyKey = asNonEmptyString(args?.idempotencyKey);
    if (!agentId || !idempotencyKey) {
      return { status: "inconclusive", reason: "agentId and idempotencyKey are required" };
    }
    if (typeof commandStatus !== "function") {
      return { status: "inconclusive", reason: "authoritative receipt lookup is unavailable" };
    }
    let assertStillCurrent;
    try {
      ({ assertStillCurrent } = await requireProvenLocalBinding(
        args?.expectedGatewayUrl,
        args?.expectedSourceGeneration,
      ));
    } catch (error) {
      return {
        status: "inconclusive",
        reason: error instanceof Error ? error.message : "local source verification failed",
      };
    }
    let resp;
    try {
      resp = await commandStatus(idempotencyKey);
    } catch (error) {
      return {
        status: "inconclusive",
        reason: error instanceof Error ? error.message : "receipt lookup failed",
      };
    }
    try {
      await assertStillCurrent();
    } catch (error) {
      return {
        status: "inconclusive",
        reason: error instanceof Error ? error.message : "active Nexus source changed",
      };
    }
    if (!resp || resp.ok !== true || !resp.result || typeof resp.result !== "object" || resp.result.ok !== true) {
      return { status: "inconclusive", reason: "daemon receipt lookup unavailable" };
    }
    // Nexus 0.3.9 `live.command.status` collapses receipt DB errors into `found: false`.
    // Never treat `found: false` as authoritative proof of non-delivery; retain uncertain state.
    if (resp.result.found === false) {
      return { status: "inconclusive", reason: "command receipt not confirmed; retaining uncertain state" };
    }
    if (resp.result.found !== true) {
      return { status: "inconclusive", reason: "unexpected receipt status response" };
    }
    const outcome =
      resp.result.outcome && typeof resp.result.outcome === "object"
        ? resp.result.outcome
        : null;
    const result =
      outcome && outcome.result && typeof outcome.result === "object"
        ? outcome.result
        : null;
    // Require exact CommandIntents::receipt shape (`commandId === idempotencyKey`) so an unrelated
    // operator DM outcome (`result: { messageId }` without `commandId`) can never falsely settle.
    if (!result || asNonEmptyString(result.commandId) !== idempotencyKey) {
      return {
        status: "inconclusive",
        reason: "receipt does not match durable notification command",
      };
    }
    const cmdStatus = asNonEmptyString(result.status);
    // Require an actual delivery messageId (never invent one from commandId/idempotencyKey):
    // Nexus 0.3.9 stores muted_for_agent as `done` and `live.command.status` omits result_json/messageId.
    const messageId = asNonEmptyString(result.messageId);
    if (cmdStatus === "done" && messageId) {
      return {
        status: "delivered",
        messageId,
      };
    }
    return {
      status: "inconclusive",
      reason:
        cmdStatus === "done"
          ? "notification command done without delivery messageId"
          : `notification command status is ${cmdStatus || "unknown"}`,
    };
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
      const proven = await requireProvenLocalBinding(
        args?.expectedGatewayUrl,
        args?.expectedSourceGeneration,
      );
      binding = proven.binding;
      Message = proven.loadedObjects.Message;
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
    const { Message } = await objects();
    const preReadStatus = typeof activeSource === "function" ? await activeSource() : null;
    if (!sameSourceFence(startStatus, preReadStatus, binding?.nodeId, expectedGatewayUrl, expectedGen)) {
      throw new Error("Local Nexus source changed before read");
    }
    routedLocal = true;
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
