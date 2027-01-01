"use strict";

// Electron main-process bridge live stream host.
// Lazily connects to `lens-bridge.sock` via `createBridgeLiveClient`, tracks
// live capability status, and fans out live events to subscribed renderer windows.
const STATUS_CHANNEL = "lens:bridge-live-status";
const SUBSCRIBE_CHANNEL = "lens:bridge-live-subscribe";
const UNSUBSCRIBE_CHANNEL = "lens:bridge-live-unsubscribe";
const EVENT_CHANNEL = "lens:bridge-live-event";
const REQUEST_CHANNEL = "lens:bridge-live-request";
const RESET_OFFSETS_CHANNEL = "lens:bridge-live-reset-offsets";

const ALLOWED_REQUEST_METHODS = new Set([
  "ping",
  "core.query",
  "session.facts",
  "live.wal.read",
  "live.command",
  "live.command.status",
  "session.compact",
  "terminal.attach",
  "terminal.start",
  "terminal.input",
  "terminal.resize",
  "terminal.detach",
]);

const ALLOWED_CORE_QUERIES = new Set([
  "whoami",
  "session.history",
  "session.history.block",
  "local.sessionQueue.read",
  "local.sessionQueue.mutate",
  "local.daemon.sendNowCapability",
  "send_now",
  "questions.pending",
  "agent.acp.state",
  "agent.doctor",
  "agent.runtime.list",
  "local.runtime.subagentsRecent",
  "channels.list",
  "thread.history",
  "dm.history",
  "dm.recency",
  "messages.read",
  "messages.search",
  "thread.metadata.get",
  "session.commands",
  "session.skills",
  "agent.access",
  "agent.activity",
  "plugin.list",
]);

const ALLOWED_LIVE_COMMANDS = new Set([
  "chat.send",
  "chat.stop",
  "chat.steer",
  "chat.compact",
  "question.answer",
  "agent.model",
  "agent.effort",
  "agent.evict",
  "agent.delete",
  "agent.restart",
  "agent.rename",
  "agent.kill",
  "agent.switch_mode",
  "agent.avatar.set",
  "agent.job_role.set",
  "session.fork",
  "session.rewind",
  "session.command",
  "message.post",
  "message.dm",
  "thread.new",
  "thread.rename",
  "thread.delete",
  "thread.archive",
  "thread.addMember",
  "thread.removeMember",
  "thread.metadata.set",
  "topic.subscribe",
  "topic.unsubscribe",
  "unread.seen",
]);

const LONG_LIFECYCLE_COMMANDS = new Set([
  "agent.restart",
  "agent.switch_mode",
  "session.fork",
  "session.rewind",
]);
const LONG_LIFECYCLE_TIMEOUT_MS = 90_000;

const MAX_CACHED_OPEN_TURNS = 256;
const MAX_CACHED_FRAMES = 20_000;
const MAX_CACHED_BYTES = 16 * 1024 * 1024;
const MAX_COMPLETED_TURN_IDS = 512;
const MAX_RECORDED_TURNS = 256;
const MAX_STATE_EVENTS = 512;

function estimateFrameBytes(frame) {
  try {
    return Buffer.byteLength(JSON.stringify(frame), "utf8");
  } catch {
    return 1024;
  }
}

const COALESCED_STATE_EVENTS = new Set([
  "live.agent_status",
  "live.agent_health",
  "live.queue",
  "live.unread",
  "live.accounts",
  "live.plugins",
  "live.approval_rules",
  "live.question",
  "live.settled",
  "live.thread",
]);

function asStr(value) {
  return typeof value === "string" ? value.trim() : "";
}

function asObj(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function validQueueMutation(request) {
  const id = value => Boolean(asStr(value)) && value === asStr(value);
  const revision = value => Number.isSafeInteger(value) && value >= 0;
  if (!asObj(request) || !id(request.agentId) || !id(request.expectedSessionId) ||
      !id(request.clientMutationId)) return false;
  const fields = ["agentId", "expectedSessionId", "clientMutationId", "action"];
  if (request.action === "reorder") {
    const ids = request.commandIds, expected = request.expectedRevisions;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id) || new Set(ids).size !== ids.length ||
        !Array.isArray(expected) || expected.length !== ids.length ||
        !expected.every(row => asObj(row) && Object.keys(row).length === 2 &&
          ids.includes(row.commandId) && revision(row.revision)) ||
        new Set(expected.map(row => row.commandId)).size !== ids.length) return false;
    fields.push("commandIds", "expectedRevisions");
  } else {
    if (!["edit", "cancel", "redirect_now"].includes(request.action) ||
        !id(request.commandId) || !revision(request.expectedRevision)) return false;
    fields.push("commandId", "expectedRevision");
    if (request.action === "edit") {
      if (!asStr(request.text)) return false;
      fields.push("text");
    }
  }
  return Object.keys(request).every(key => fields.includes(key));
}

function isCompleteTurnReceipt(frame) {
  const outer = asObj(frame);
  if (!outer) return false;
  const inner = asObj(outer.data) || outer;
  const payload = asObj(inner.payload) || inner;
  if (outer.dropped === true || inner.dropped === true || payload.dropped === true) return false;
  const complete =
    typeof outer.complete === "boolean"
      ? outer.complete
      : typeof inner.complete === "boolean"
        ? inner.complete
        : typeof payload.complete === "boolean"
          ? payload.complete
          : null;
  if (complete !== true) return false;
  for (const candidate of [outer.missingPieces, inner.missingPieces, payload.missingPieces]) {
    if (candidate === undefined || candidate === null) continue;
    if (!Array.isArray(candidate) || candidate.length > 0) return false;
  }
  const expected =
    outer.expectedPieces ?? inner.expectedPieces ?? payload.expectedPieces ?? null;
  if (expected !== null && (typeof expected !== "number" || !Number.isFinite(expected) || expected < 1)) {
    return false;
  }
  const recorded =
    outer.recordedPieces ?? inner.recordedPieces ?? payload.recordedPieces ?? null;
  if (recorded !== null) {
    if (typeof recorded !== "number" || !Number.isFinite(recorded) || recorded < 1) return false;
    if (typeof expected === "number" && recorded !== expected) return false;
  }
  return true;
}

function scopedTurnKey(sessionId, helperId, turnId) {
  if (!turnId) return "";
  return `live:${sessionId || ""}:${helperId || ""}:${turnId}`;
}

function extractReceiptScope(frame) {
  const outer = asObj(frame);
  if (!outer) return null;
  const inner = asObj(outer.data) || outer;
  const payload = asObj(inner.payload) || inner;
  const sessionId = asStr(outer.sessionId) || asStr(inner.sessionId) || asStr(payload.sessionId);
  const helperId = asStr(outer.helperId) || asStr(inner.helperId) || asStr(payload.helperId);
  const turnId = asStr(inner.turnId) || asStr(payload.turnId) || asStr(outer.turnId);
  if (!turnId || !sessionId) return null;
  return {
    sessionId,
    helperId,
    turnId,
    scopedKey: scopedTurnKey(sessionId, helperId, turnId),
  };
}

function extractTurnMeta(frame, fallbackMeta) {
  const outer = asObj(frame);
  if (!outer) return null;
  const inner = asObj(outer.data) || outer;
  const payload = asObj(inner.payload) || inner;
  const fb = asObj(fallbackMeta) || {};
  const sessionId = asStr(outer.sessionId) || asStr(inner.sessionId) || asStr(payload.sessionId) || asStr(fb.sessionId);
  const agentId = asStr(outer.agentId) || asStr(inner.agentId) || asStr(payload.agentId) || asStr(fb.agentId);
  const helperId = asStr(outer.helperId) || asStr(inner.helperId) || asStr(payload.helperId) || asStr(fb.helperId);
  const turnId = asStr(inner.turnId) || asStr(payload.turnId) || asStr(outer.turnId) || asStr(fb.turnId);
  const pieceKind = asStr(inner.pieceKind) || asStr(inner.kind) || asStr(outer.event);
  const rawSeq = inner.pieceSeq ?? payload.pieceSeq ?? null;
  const pieceSeq = typeof rawSeq === "number" && Number.isFinite(rawSeq) ? Math.floor(rawSeq) : null;
  const liveSeq = typeof outer.liveSeq === "number" && Number.isFinite(outer.liveSeq) ? outer.liveSeq : 0;
  const bridgeSeq = typeof outer.bridgeSeq === "number" && Number.isFinite(outer.bridgeSeq) ? outer.bridgeSeq : 0;
  const rawStarted =
    (typeof outer.occurredAt === "number" && Number.isFinite(outer.occurredAt) ? outer.occurredAt : 0) ||
    (typeof inner.occurredAt === "number" && Number.isFinite(inner.occurredAt) ? inner.occurredAt : 0) ||
    (typeof fb.startedAt === "number" && Number.isFinite(fb.startedAt) ? fb.startedAt : 0);
  const walKey = turnId
    ? scopedTurnKey(sessionId, helperId, turnId)
    : asStr(fb.walKey) || (sessionId ? `live:${sessionId}:${helperId}` : "");
  if (!walKey) return null;
  const dedupKey =
    pieceSeq !== null
      ? `seq:${pieceSeq}:${pieceKind}`
      : `raw:${pieceKind}:${liveSeq}:${bridgeSeq}`;
  const frameEnded =
    pieceKind === "turn_end" ||
    inner.ended === true ||
    inner.snapshotTurnEnded === true ||
    outer.snapshotTurnEnded === true;
  return {
    sessionId,
    agentId,
    helperId,
    turnId,
    startedAt: rawStarted,
    pieceKind,
    pieceSeq,
    liveSeq,
    bridgeSeq,
    walKey,
    dedupKey,
    frameEnded,
  };
}

function computeStateEventKey(eventName, data) {
  const outer = asObj(data) || {};
  const inner = asObj(outer.data) || outer;
  const payload = asObj(inner.payload) || inner;
  if (eventName === "live.accounts" || eventName === "live.plugins" || eventName === "live.approval_rules") {
    return eventName;
  }
  if (eventName === "live.agent_status" || eventName === "live.agent_health" || eventName === "live.queue") {
    const agentId = asStr(outer.agentId) || asStr(inner.agentId);
    const sessionId = asStr(outer.sessionId) || asStr(inner.sessionId);
    return `${eventName}:${agentId}:${sessionId}`;
  }
  if (eventName === "live.unread") {
    const key =
      asStr(outer.threadId) ||
      asStr(inner.threadId) ||
      asStr(outer.sessionId) ||
      asStr(inner.sessionId) ||
      asStr(outer.agentId) ||
      asStr(inner.agentId);
    return `${eventName}:${key}`;
  }
  if (eventName === "live.question") {
    const qid = asStr(inner.questionId) || asStr(inner.requestId) || asStr(payload.requestId) || asStr(outer.sessionId);
    return `live.question:${qid}`;
  }
  if (eventName === "live.settled") {
    const qid = asStr(inner.questionId) || asStr(payload.requestId) || asStr(outer.sessionId);
    return `live.settled:${qid}`;
  }
  if (eventName === "live.thread") {
    const tid = asStr(inner.threadId) || asStr(inner.name) || asStr(outer.threadId);
    return `live.thread:${tid}`;
  }
  return null;
}

function createBridgeLiveHost({ load, nexusHome, windows, previousDismissals, onDeliveryReady, onDaemonConnected, onLogSettingsChanged, warn = () => {} }) {
  let client = null;
  let lastStatus = { available: false, reason: "not_started" };
  let baseSubscribed = null;
  let latestCutoffSeq = 0;
  let totalCachedFrames = 0;
  let totalCachedBytes = 0;
  let evictedOpenTurns = 0;
  // The aggregate also includes remote omissions with no known owner.
  // Keep bounded identities only for the turns this host actually evicted.
  const omittedTurns = new Map();
  const openTurnFrames = new Map();
  const completedTurnKeys = new Set();
  const recentRecordedTurns = [];
  const latestStateEvents = new Map();
  // Keep recording state independently of the busy general unread cache.
  // Match BridgeLiveHub's incident ordering, including recovery before replay.
  const recordingHeads = new Map();
  let recordingDaemonBoot = null;
  let recordingBoot = null;

  function rememberRecording(head) {
    if (head?.action !== "recording_fallback_notice") return;
    const { action, sessionId, agentId, startedAt, reason, severity } = head;
    if (typeof sessionId !== "string" || !sessionId.trim() ||
        (agentId != null && (typeof agentId !== "string" || !agentId.trim())) ||
        !Number.isSafeInteger(startedAt) || startedAt <= 0) return;
    // A successful backup append cannot clear a native recording failure, or vice versa.
    const failed = severity === "error";
    if (!failed && severity !== "info") return;
    const source = reason === (failed ? "proxy_backup_write_failed" : "proxy_backup_write_resumed")
      ? "backup" : reason === (failed ? "native_recording_write_failed" : "native_recording_write_resumed")
        ? "native" : null;
    if (!source) return;
    const writes = recordingHeads.get(sessionId) ?? new Map();
    const old = writes.get(source);
    if (old) {
      if (startedAt < old.startedAt) return;
      if (startedAt === old.startedAt && (old.severity === "info" || failed)) return;
      if (!failed && old.severity === "error" && (old.startedAt !== startedAt ||
          (old.agentId && agentId && old.agentId !== agentId))) return;
    }
    recordingHeads.delete(sessionId);
    writes.set(source, { action, sessionId, agentId: agentId ?? null, startedAt, reason, severity });
    recordingHeads.set(sessionId, writes);
    if (recordingHeads.size > 1024) recordingHeads.delete(recordingHeads.keys().next().value);
  }

  function readRecordingSnapshot(frame) {
    if (frame?.bootId && recordingBoot && frame.bootId !== recordingBoot) return;
    const heads = (asObj(frame?.data) ?? frame)?.channelHeads;
    if (Array.isArray(heads)) heads.forEach(rememberRecording);
  }

  const subscribers = new Map();
  const phones = new Set();
  const { chatEvent, readQuery, chatCommand, localTarget, modelCatalog } = require("./mobileChat.cjs");

  function subscribePhone(send) {
    ensureStarted();
    phones.add(send);
    send({ type: "status", status: lastStatus });
    const catchup = buildSubscriberCatchup();
    if (catchup) {
      send(chatEvent(catchup.subscribed));
      for (const event of catchup.stateEvents) {
        const frame = chatEvent(event);
        if (frame) send(frame);
      }
    }
    return () => phones.delete(send);
  }

  async function phoneRequest({ method, params }, peer) {
    if (method === "live.command" && peer) {
      const status = lastStatus;
      const denied = { ok: false, kind: "not_sent", error: "Select a current local agent session." };
      if (!status.available || !client || !peer.current()) return denied;
      let command;
      try { command = await chatCommand(params, peer.roster); } catch { return denied; }
      if (!command || !peer.current() || status !== lastStatus) return denied;
      try {
        const result = await client.request("live.command", command);
        if (result?.callId === command.callId) return { ok: true, result };
      } catch (error) {
        if (error?.kind === "not_sent") return denied;
      }
      return { ok: false, kind: "unknown", error: "Nexus could not confirm delivery." };
    }
    if (method === "core.query" && params?.method === "agent.acp.state" && peer) {
      const { agentId, expectedSessionId } = params.params ?? {};
      const status = lastStatus;
      try {
        if (status.available && await localTarget(agentId, expectedSessionId, peer.roster) &&
            peer.current() && status === lastStatus) {
          const raw = await client.request("core.query", {
            method: "agent.acp.state", params: { agentId, expectedSessionId },
          });
          const result = modelCatalog(raw, agentId, expectedSessionId);
          if (result && peer.current() && status === lastStatus) return { ok: true, result };
        }
      } catch {}
      return { ok: false, kind: "unavailable", error: "Could not read models for this session." };
    }
    const query = method === "core.query" && readQuery(params?.method, params?.params);
    if (!query) return { ok: false, kind: "forbidden", error: "Unavailable on this phone." };
    const status = lastStatus;
    if (status.available && client) {
      try {
        const result = await client.request("core.query", query);
        if (status === lastStatus) return { ok: true, result };
      } catch {}
    }
    return { ok: false, kind: "unavailable", error: "Could not read this chat from Nexus." };
  }
  const statusListeners = new Set();

  function notifyStatus() {
    for (const listener of statusListeners) {
      try {
        listener(lastStatus);
      } catch {
        // Never let a listener break status delivery.
      }
    }
  }

  function onStatusChange(listener) {
    if (typeof listener !== "function") return () => {};
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }

  function resetCatchupState() {
    baseSubscribed = null;
    latestCutoffSeq = 0;
    totalCachedFrames = 0;
    totalCachedBytes = 0;
    evictedOpenTurns = 0;
    omittedTurns.clear();
    openTurnFrames.clear();
    completedTurnKeys.clear();
    recentRecordedTurns.length = 0;
    latestStateEvents.clear();
  }

  function rememberCompletedTurnScope(scope) {
    if (!scope || !scope.turnId || !scope.sessionId) return;
    const key = scope.scopedKey;
    omittedTurns.delete(key);
    if (!key || completedTurnKeys.has(key)) return;
    completedTurnKeys.add(key);
    if (completedTurnKeys.size > MAX_COMPLETED_TURN_IDS) {
      const oldest = completedTurnKeys.values().next().value;
      if (oldest !== undefined) completedTurnKeys.delete(oldest);
    }
  }

  function evictTurnByScope(scope) {
    if (!scope || !scope.turnId || !scope.sessionId) return;
    for (const [key, entry] of openTurnFrames.entries()) {
      if (
        entry.turnId !== scope.turnId ||
        entry.sessionId !== scope.sessionId ||
        (entry.helperId || "") !== (scope.helperId || "")
      ) {
        continue;
      }
      totalCachedFrames = Math.max(0, totalCachedFrames - entry.frames.length);
      totalCachedBytes = Math.max(0, totalCachedBytes - (entry.bytes || 0));
      openTurnFrames.delete(key);
    }
  }

  function enforceOpenTurnBounds(protectKey) {
    while (
      openTurnFrames.size > MAX_CACHED_OPEN_TURNS ||
      totalCachedFrames > MAX_CACHED_FRAMES ||
      totalCachedBytes > MAX_CACHED_BYTES
    ) {
      let victimKey = null;
      for (const [key, entry] of openTurnFrames.entries()) {
        if (key === protectKey) continue;
        if (entry.ended) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === null) {
        for (const key of openTurnFrames.keys()) {
          if (key === protectKey) continue;
          victimKey = key;
          break;
        }
      }
      if (victimKey === null) break;
      const victim = openTurnFrames.get(victimKey);
      if (victim) {
        totalCachedFrames = Math.max(0, totalCachedFrames - victim.frames.length);
        totalCachedBytes = Math.max(0, totalCachedBytes - (victim.bytes || 0));
        evictedOpenTurns += 1;
        const { agentId, sessionId, turnId, helperId } = victim;
        if (agentId && sessionId && turnId && !helperId) {
          omittedTurns.set(scopedTurnKey(sessionId, helperId, turnId), { agentId, sessionId, turnId });
          if (omittedTurns.size > MAX_COMPLETED_TURN_IDS) {
            omittedTurns.delete(omittedTurns.keys().next().value);
          }
        }
      }
      openTurnFrames.delete(victimKey);
    }
  }

  function ensureOpenTurnEntry(meta, seedTurn) {
    let entry = openTurnFrames.get(meta.walKey);
    let inserted = false;
    if (!entry) {
      entry = {
        walKey: meta.walKey,
        sessionId: meta.sessionId || "",
        agentId: meta.agentId || "",
        helperId: meta.helperId || "",
        turnId: meta.turnId || "",
        startedAt: meta.startedAt || 0,
        ended: false,
        framesTruncated: false,
        framesOmitted: 0,
        omittedFromSeq: null,
        omittedToSeq: null,
        truncatedReason: null,
        frames: [],
        bytes: 0,
        frameKeys: new Set(),
      };
      openTurnFrames.set(meta.walKey, entry);
      inserted = true;
    }
    if (!entry.sessionId && meta.sessionId) entry.sessionId = meta.sessionId;
    if (!entry.agentId && meta.agentId) entry.agentId = meta.agentId;
    if (!entry.helperId && meta.helperId) entry.helperId = meta.helperId;
    if (!entry.turnId && meta.turnId) entry.turnId = meta.turnId;
    if ((!entry.startedAt || entry.startedAt <= 0) && meta.startedAt > 0) entry.startedAt = meta.startedAt;
    if (meta.frameEnded) entry.ended = true;
    if (seedTurn) {
      if (seedTurn.ended === true || seedTurn.completed === true) entry.ended = true;
      const seedOmitted =
        typeof seedTurn.framesOmitted === "number" && Number.isFinite(seedTurn.framesOmitted)
          ? Math.max(0, Math.floor(seedTurn.framesOmitted))
          : 0;
      const seedTruncated = seedTurn.framesTruncated === true || seedOmitted > 0;
      const seedHasFrames = Array.isArray(seedTurn.frames) && seedTurn.frames.length > 0;
      if (!seedTruncated && seedHasFrames) {
        // Authoritative full snapshot for this turn recovers prior per-turn omissions
        // while keeping the turn unsaved in `openTurnFrames` until confirmed complete.
        entry.framesTruncated = false;
        entry.framesOmitted = 0;
        entry.omittedFromSeq = null;
        entry.omittedToSeq = null;
        entry.truncatedReason = null;
      } else if (seedTruncated) {
        entry.framesTruncated = true;
        if (seedOmitted > entry.framesOmitted) {
          entry.framesOmitted = seedOmitted;
        }
        if (typeof seedTurn.omittedFromSeq === "number") {
          entry.omittedFromSeq =
            entry.omittedFromSeq === null
              ? seedTurn.omittedFromSeq
              : Math.min(entry.omittedFromSeq, seedTurn.omittedFromSeq);
        }
        if (typeof seedTurn.omittedToSeq === "number") {
          entry.omittedToSeq =
            entry.omittedToSeq === null
              ? seedTurn.omittedToSeq
              : Math.max(entry.omittedToSeq, seedTurn.omittedToSeq);
        }
        if (typeof seedTurn.truncatedReason === "string" && seedTurn.truncatedReason) {
          entry.truncatedReason = seedTurn.truncatedReason;
        }
      }
    }
    if (inserted) {
      enforceOpenTurnBounds(meta.walKey);
    }
    return entry;
  }

  function ingestOpenTurnFrame(frame, fallbackMeta) {
    const meta = extractTurnMeta(frame, fallbackMeta);
    if (!meta) return;
    if (meta.bridgeSeq > latestCutoffSeq) latestCutoffSeq = meta.bridgeSeq;
    else if (meta.liveSeq > latestCutoffSeq) latestCutoffSeq = meta.liveSeq;
    if (meta.turnId && meta.sessionId && completedTurnKeys.has(scopedTurnKey(meta.sessionId, meta.helperId, meta.turnId))) {
      return;
    }

    const entry = ensureOpenTurnEntry(meta, null);
    if (entry.frameKeys.has(meta.dedupKey)) return;
    const frameBytes = estimateFrameBytes(frame);
    // Precheck before evicting siblings: if protected entry + incoming frame cannot fit alone,
    // record explicit truncation on this entry without evicting sibling turns.
    if (entry.bytes + frameBytes > MAX_CACHED_BYTES || entry.frames.length + 1 > MAX_CACHED_FRAMES) {
      entry.framesTruncated = true;
      entry.framesOmitted += 1;
      const seqHint = meta.liveSeq || meta.bridgeSeq || meta.pieceSeq;
      if (typeof seqHint === "number" && seqHint > 0) {
        entry.omittedFromSeq =
          entry.omittedFromSeq === null ? seqHint : Math.min(entry.omittedFromSeq, seqHint);
        entry.omittedToSeq =
          entry.omittedToSeq === null ? seqHint : Math.max(entry.omittedToSeq, seqHint);
      }
      if (!entry.truncatedReason) {
        entry.truncatedReason = "open_turn_byte_budget";
      }
      return;
    }
    entry.frameKeys.add(meta.dedupKey);
    entry.frames.push(frame);
    entry.bytes += frameBytes;
    totalCachedFrames += 1;
    totalCachedBytes += frameBytes;
    enforceOpenTurnBounds(meta.walKey);
  }

  function ingestSnapshotOpenTurns(rawSnapshot) {
    const snapObj = asObj(rawSnapshot);
    if (!snapObj) return;
    const snapData = asObj(snapObj.data) || snapObj;

    const incomingOpenTurnsTruncated =
      snapData.openTurnsTruncated === true ||
      (typeof snapData.openTurnsOmitted === "number" && snapData.openTurnsOmitted > 0) ||
      (Array.isArray(snapData.truncatedSections) && snapData.truncatedSections.includes("openTurns"));
    if (Array.isArray(snapData.openTurns) && !incomingOpenTurnsTruncated) {
      evictedOpenTurns = 0;
      omittedTurns.clear();
    } else if (typeof snapData.openTurnsOmitted === "number" && snapData.openTurnsOmitted > evictedOpenTurns) {
      evictedOpenTurns = snapData.openTurnsOmitted;
    }

    if (Array.isArray(snapData.recordedTurns)) {
      for (const rec of snapData.recordedTurns) {
        recentRecordedTurns.push(rec);
        const scope = extractReceiptScope(rec);
        if (scope && isCompleteTurnReceipt(rec)) {
          rememberCompletedTurnScope(scope);
          evictTurnByScope(scope);
        }
      }
      if (recentRecordedTurns.length > MAX_RECORDED_TURNS) {
        recentRecordedTurns.splice(0, recentRecordedTurns.length - MAX_RECORDED_TURNS);
      }
    }

    if (Array.isArray(snapData.openTurns)) {
      for (const openTurn of snapData.openTurns) {
        const turnObj = asObj(openTurn);
        if (!turnObj) continue;
        const rawFrames = Array.isArray(turnObj.frames) ? turnObj.frames : [];
        const tid = asStr(turnObj.turnId);
        const sid = asStr(turnObj.sessionId);
        const aid = asStr(turnObj.agentId);
        const hid = asStr(turnObj.helperId);
        const startedAt =
          typeof turnObj.startedAt === "number" && Number.isFinite(turnObj.startedAt)
            ? turnObj.startedAt
            : 0;
        if (tid && sid && completedTurnKeys.has(scopedTurnKey(sid, hid, tid))) continue;
        const fallbackMeta = {
          sessionId: sid,
          agentId: aid,
          helperId: hid,
          turnId: tid,
          startedAt,
          walKey: tid ? scopedTurnKey(sid, hid, tid) : "",
        };
        if (fallbackMeta.walKey) {
          ensureOpenTurnEntry(
            {
              ...fallbackMeta,
              frameEnded: turnObj.ended === true || turnObj.completed === true,
            },
            turnObj,
          );
        }
        for (const frame of rawFrames) {
          ingestOpenTurnFrame(frame, fallbackMeta);
        }
      }
    }
  }

  function seedFromSubscribed(event) {
    resetCatchupState();
    const rawSnapshot = asObj(event.snapshot);
    const snapData = rawSnapshot ? asObj(rawSnapshot.data) : null;
    baseSubscribed = {
      daemonBootId: typeof event.daemonBootId === "string" ? event.daemonBootId : "",
      cutoffSeq: typeof event.cutoffSeq === "number" && Number.isFinite(event.cutoffSeq) ? event.cutoffSeq : 0,
      snapshot: rawSnapshot
        ? snapData
          ? { ...rawSnapshot, data: { ...snapData } }
          : { ...rawSnapshot }
        : null,
      walErrors: Array.isArray(event.walErrors) ? [...event.walErrors] : undefined,
    };
    latestCutoffSeq = baseSubscribed.cutoffSeq;
    // IPC and the live stream have separate boot IDs. A reconnect may omit the snapshot.
    const sameDaemon = recordingDaemonBoot === baseSubscribed.daemonBootId;
    const liveBoot = asStr(rawSnapshot?.bootId) || (sameDaemon ? recordingBoot : null);
    if (!sameDaemon || recordingBoot !== liveBoot) recordingHeads.clear();
    recordingDaemonBoot = baseSubscribed.daemonBootId;
    recordingBoot = liveBoot;
    readRecordingSnapshot(rawSnapshot);

    // Seed ONLY from in-memory `snapshot.openTurns` (and `recordedTurns`).
    // Never promote legacy disk WAL (`event.replay`) into in-memory `openTurns`.
    ingestSnapshotOpenTurns(rawSnapshot);
  }

  function recordLiveEvent(event) {
    if (!baseSubscribed) return;
    const eventName = typeof event.event === "string" ? event.event : "";
    const data = asObj(event.data);
    if (!eventName || !data) return;
    // Never attach the current boot's recording heads to an older envelope.
    if (eventName === "live.snapshot" && data.bootId && recordingBoot &&
        data.bootId !== recordingBoot) return;

    const seq =
      typeof data.bridgeSeq === "number" && Number.isFinite(data.bridgeSeq)
        ? data.bridgeSeq
        : typeof data.liveSeq === "number" && Number.isFinite(data.liveSeq)
          ? data.liveSeq
          : 0;
    if (seq > latestCutoffSeq) latestCutoffSeq = seq;

    // Nexus also delivers recording receipts as pieces. Even incomplete receipts
    // are bookkeeping, never content for an open turn.
    const inner = asObj(data.data) || data;
    if (eventName === "live.turn_recorded" ||
        (eventName === "live.piece" && inner.pieceKind === "turn_recorded")) {
      const scope = extractReceiptScope(data);
      recentRecordedTurns.push(scope ? {
        ...inner,
        sessionId: scope.sessionId,
        helperId: scope.helperId,
        turnId: scope.turnId,
        agentId: data.agentId ?? inner.agentId,
      } : inner);
      if (recentRecordedTurns.length > MAX_RECORDED_TURNS) {
        recentRecordedTurns.shift();
      }
      if (scope && isCompleteTurnReceipt(data)) {
        rememberCompletedTurnScope(scope);
        evictTurnByScope(scope);
      }
      return;
    }

    if (eventName === "live.piece") {
      ingestOpenTurnFrame(data, undefined);
      return;
    }

    if (eventName === "live.unread") {
      const head = asObj(data.data) ?? data;
      if (head.action === "recording_fallback_notice") {
        if (!data.bootId || !recordingBoot || data.bootId === recordingBoot) rememberRecording(head);
        return;
      }
    }

    if (eventName === "live.snapshot") {
      readRecordingSnapshot(data);
      const snapData = asObj(data.data);
      baseSubscribed.snapshot = snapData
        ? { ...data, data: { ...snapData } }
        : { ...data };
      ingestSnapshotOpenTurns(data);
      return;
    }

    if (COALESCED_STATE_EVENTS.has(eventName)) {
      const key = computeStateEventKey(eventName, data);
      if (!key) return;
      if (eventName === "live.settled") {
        const qid = key.slice("live.settled:".length);
        if (qid) latestStateEvents.delete(`live.question:${qid}`);
      }
      latestStateEvents.delete(key);
      latestStateEvents.set(key, event);
      while (latestStateEvents.size > MAX_STATE_EVENTS) {
        const oldest = latestStateEvents.keys().next().value;
        if (oldest === undefined) break;
        latestStateEvents.delete(oldest);
      }
    }
  }

  function buildSubscriberCatchup() {
    if (!baseSubscribed) return null;
    const openTurns = [];
    for (const entry of openTurnFrames.values()) {
      if (entry.frames.length === 0 && !entry.framesTruncated) continue;
      openTurns.push({
        sessionId: entry.sessionId,
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.helperId ? { helperId: entry.helperId } : {}),
        turnId: entry.turnId,
        startedAt: entry.startedAt,
        ended: entry.ended,
        ...(entry.framesTruncated ? { framesTruncated: true } : {}),
        ...(entry.framesOmitted > 0 ? { framesOmitted: entry.framesOmitted } : {}),
        ...(entry.omittedFromSeq !== null ? { omittedFromSeq: entry.omittedFromSeq } : {}),
        ...(entry.omittedToSeq !== null ? { omittedToSeq: entry.omittedToSeq } : {}),
        ...(entry.truncatedReason ? { truncatedReason: entry.truncatedReason } : {}),
        frames: [...entry.frames],
      });
    }
    const truncFields =
      evictedOpenTurns > 0
        ? { openTurnsTruncated: true, openTurnsOmitted: evictedOpenTurns, omittedTurns: [...omittedTurns.values()] }
        : {};
    let snapshot = null;
    if (baseSubscribed.snapshot) {
      const baseData = asObj(baseSubscribed.snapshot.data);
      snapshot = baseData
        ? {
            ...baseSubscribed.snapshot,
            data: {
              ...baseData,
              openTurns,
              recordedTurns: [...recentRecordedTurns],
              ...truncFields,
            },
          }
        : {
            ...baseSubscribed.snapshot,
            openTurns,
            recordedTurns: [...recentRecordedTurns],
            ...truncFields,
          };
    } else if (openTurns.length > 0 || recentRecordedTurns.length > 0 || evictedOpenTurns > 0) {
      snapshot = {
        openTurns,
        recordedTurns: [...recentRecordedTurns],
        ...truncFields,
      };
    }
    // The original snapshot may predate a recovery. Replace only our
    // channel heads, leaving ordinary threads and their read state intact.
    if (recordingBoot) snapshot = { ...snapshot, bootId: recordingBoot };
    if (recordingHeads.size) {
      snapshot ??= {};
      const inner = asObj(snapshot.data) ?? snapshot;
      const heads = Array.isArray(inner.channelHeads) ? inner.channelHeads : [];
      inner.channelHeads = [
        ...heads.filter(head => head?.action !== "recording_fallback_notice"),
        ...Array.from(recordingHeads.values()).flatMap(writes => Array.from(writes.values())),
      ];
    }
    return {
      subscribed: {
        type: "subscribed",
        daemonBootId: baseSubscribed.daemonBootId,
        cutoffSeq: latestCutoffSeq,
        snapshot,
        replay: [],
        ...(baseSubscribed.walErrors && baseSubscribed.walErrors.length > 0
          ? { walErrors: [...baseSubscribed.walErrors] }
          : {}),
      },
      stateEvents: [...latestStateEvents.values()],
    };
  }

  function broadcast(payload) {
    if (phones.size) {
      const frame = chatEvent(payload);
      if (frame) for (const send of phones) send(frame);
    }
    for (const wc of subscribers.keys()) {
      if (wc.isDestroyed()) {
        subscribers.delete(wc);
        continue;
      }
      try {
        wc.send(EVENT_CHANNEL, payload);
      } catch {
        subscribers.delete(wc);
      }
    }
  }

  function ensureStarted() {
    if (client) return;
    const home = typeof nexusHome === "function" ? nexusHome() : nexusHome;
    if (!home) return;
    try {
      const bundle = load();
      if (typeof bundle?.createBridgeLiveClient !== "function") {
        lastStatus = { available: false, reason: "bundle_missing_bridge_live" };
        return;
      }
      client = bundle.createBridgeLiveClient({
        nexusHome: home,
        onEvent(event) {
          if (event.type === "status") {
            if (!event.status.available || event.status.daemonBootId !== lastStatus.daemonBootId) windows?.reset();
            lastStatus = event.status;
            if (!event.status.available) resetCatchupState();
            notifyStatus();
          } else if (event.type === "subscribed") {
            seedFromSubscribed(event);
            if (typeof onDaemonConnected === "function") {
              try { onDaemonConnected(); } catch { warn("log_settings.sync_failed"); }
            }
          } else if (event.type === "event") {
            recordLiveEvent(event);
            if (
              typeof onLogSettingsChanged === "function" &&
              (event.event === "logs.settings.changed" || event.event === "logs_settings_changed")
            ) {
              try { onLogSettingsChanged(event.data); } catch { warn("log_settings.event_failed"); }
            }
          } else if (event.type === "gap") {
            for (const wc of subscribers.keys()) subscribers.set(wc, Symbol());
            windows?.reset();
          }
          broadcast(event);
          if (!onDeliveryReady) return;
          // A live subscription can recover a disconnected source. A recipient
          // becoming reachable only wakes notices for that exact agent.
          try {
            if (event.type === "subscribed") onDeliveryReady(null);
            if (event.type === "event" && event.event === "live.agent_status") {
              const frame = event.data;
              const data = frame?.data ?? frame;
              const agentId = asStr(frame?.agentId) || asStr(data?.agentId);
              if (agentId && !data.removed && !data.deleted &&
                  (data.presence === "online" || data.presence === "busy")) onDeliveryReady(agentId);
            }
          } catch {
            warn("bridge.live.delivery_wake_failed");
          }
        },
      });
      client.start();
    } catch {
      warn("bridge.live.start_failed");
    }
  }

  function connect(ipcMain, assertMainFrame) {
    ipcMain.handle(STATUS_CHANNEL, (event) => {
      if (assertMainFrame) assertMainFrame(event, "read bridge live status");
      ensureStarted();
      return lastStatus;
    });
    ipcMain.on(SUBSCRIBE_CHANNEL, (event) => {
      if (assertMainFrame) assertMainFrame(event, "subscribe bridge live");
      const wc = event.sender;
      const alreadySubscribed = subscribers.has(wc);
      if (alreadySubscribed) windows?.retire(wc);
      subscribers.set(wc, Symbol());
      if (!alreadySubscribed) {
        wc.once("destroyed", () => {
          subscribers.delete(wc);
          if (subscribers.size === 0) {
            client?.resetOffsets?.();
          }
        });
      }
      ensureStarted();
      try {
        wc.send(EVENT_CHANNEL, { type: "status", status: lastStatus });
        const catchup = buildSubscriberCatchup();
        if (catchup) {
          wc.send(EVENT_CHANNEL, catchup.subscribed);
          for (const stateEvent of catchup.stateEvents) {
            wc.send(EVENT_CHANNEL, stateEvent);
          }
        }
      } catch {}
    });
    if (windows) ipcMain.handle("lens:nexus-connect", async event => {
      if (assertMainFrame) assertMainFrame(event, "connect to local Nexus");
      const status = lastStatus, subscription = subscribers.get(event.sender);
      const current = () => status.available && status === lastStatus && !!subscription &&
        subscribers.get(event.sender) === subscription;
      if (!current()) return;
      return windows.grant(event, status.daemonBootId, current);
    });
    ipcMain.handle(REQUEST_CHANNEL, async (event, payload) => {
      if (assertMainFrame) assertMainFrame(event, "request bridge live");
      const method = typeof payload?.method === "string" ? payload.method : "";
      if (!ALLOWED_REQUEST_METHODS.has(method)) {
        return { ok: false, error: `Unsupported bridge method: ${method}`, kind: "forbidden" };
      }
      const rawParams =
        payload?.params && typeof payload.params === "object" && !Array.isArray(payload.params)
          ? payload.params
          : {};
      // Never accept an operatorProof from renderer IPC; only the main process signs commands.
      let params = Object.prototype.hasOwnProperty.call(rawParams, "operatorProof")
        ? (() => {
            const copy = { ...rawParams };
            delete copy.operatorProof;
            return copy;
          })()
        : rawParams;
      let dismissalScope;
      if (method === "core.query" && params.method === "local.sessionQueue.read" && params.dismissalScope) {
        dismissalScope = params.dismissalScope;
        params = { method: params.method, params: params.params };
      }
      if (method === "core.query") {
        const innerMethod = typeof params.method === "string" ? params.method : "";
        if (!ALLOWED_CORE_QUERIES.has(innerMethod)) {
          return { ok: false, error: `Unsupported bridge query: ${innerMethod}`, kind: "forbidden" };
        }
      }
      let requestOptions;
      if (method === "core.query" && params.method === "send_now") {
        // Nexus spells this as a query, but it presses a key. Never queue or retry it.
        const target = params.params;
        if (!target || !["agentId", "expectedSessionId", "name"].every(key =>
          typeof target[key] === "string" && target[key].trim() && target[key].trim() === target[key]) ||
          Object.keys(target).length !== 3) {
          return { ok: false, error: "Send now requires one exact session", kind: "forbidden" };
        }
        requestOptions = { command: true };
      }
      if (method === "live.command") {
        const innerMethod = typeof params.method === "string" ? params.method : "";
        if (!ALLOWED_LIVE_COMMANDS.has(innerMethod)) {
          return { ok: false, error: `Unsupported bridge command: ${innerMethod}`, kind: "forbidden" };
        }
        if (LONG_LIFECYCLE_COMMANDS.has(innerMethod)) {
          requestOptions = { timeoutMs: LONG_LIFECYCLE_TIMEOUT_MS };
        }
      }
      ensureStarted();
      if (!client || typeof client.request !== "function") {
        return { ok: false, error: lastStatus?.reason || "bridge_unavailable", kind: "unavailable" };
      }
      try {
        if (method === "core.query" && params.method === "local.sessionQueue.mutate") {
          const request = params.params?.request;
          if (!validQueueMutation(request)) {
            return { ok: false, error: "Invalid queue action or session", kind: "forbidden" };
          }
          const connection = lastStatus;
          const subscription = subscribers.get(event.sender);
          const viewer = await client.request("core.query", { method: "whoami", params: {} });
          const project = asStr(viewer?.localOperatorProject) || asStr(viewer?.project);
          if (!project || !connection.available || connection !== lastStatus ||
              !subscription || subscription !== subscribers.get(event.sender)) {
            return { ok: false, error: "Local queue connection changed", kind: "not_sent" };
          }
          params = { method: params.method, params: { project, now: Date.now(), request } };
          requestOptions = { command: true };
        }
        const result = requestOptions
          ? await client.request(method, params, requestOptions)
          : await client.request(method, params);
        if (previousDismissals && dismissalScope && Array.isArray(result?.commands) &&
            result.commands.some(command => command.state === "failed")) {
          try {
            const viewer = await client.request("core.query", { method: "whoami", params: {} });
            const dismissed = previousDismissals(dismissalScope, viewer, params.params, result);
            return { ok: true, result: { ...result, dismissed } };
          } catch {
            warn("lens.queue.previous_dismissals_unavailable");
          }
        }
        return { ok: true, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const kind = error && typeof error === "object" && typeof error.kind === "string"
          ? error.kind
          : undefined;
        const code = error && typeof error === "object" && typeof error.code === "number"
          ? error.code
          : undefined;
        const data = error && typeof error === "object" && error.data !== undefined && typeof error.data === "object"
          ? error.data
          : undefined;
        return {
          ok: false,
          error: message,
          ...(kind ? { kind } : {}),
          ...(code !== undefined ? { code } : {}),
          ...(data !== undefined ? { data } : {}),
        };
      }
    });
    ipcMain.on(UNSUBSCRIBE_CHANNEL, (event) => {
      windows?.retire(event.sender);
      subscribers.delete(event.sender);
      if (subscribers.size === 0) {
        client?.resetOffsets?.();
      }
    });
    ipcMain.on(RESET_OFFSETS_CHANNEL, (_event, sessionId) => {
      const clean =
        typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : undefined;
      client?.resetOffsets?.(clean);
    });
  }

  function stop() {
    windows?.reset();
    subscribers.clear();
    phones.clear();
    recordingHeads.clear();
    recordingDaemonBoot = null;
    recordingBoot = null;
    resetCatchupState();
    client?.stop?.();
    client = null;
    lastStatus = { available: false, reason: "stopped" };
    notifyStatus();
  }

  async function commandStatus(callId) {
    const clean = typeof callId === "string" ? callId.trim() : "";
    if (!clean) {
      return { ok: false, error: "callId is required", kind: "invalid" };
    }
    ensureStarted();
    if (!client || typeof client.request !== "function") {
      return { ok: false, error: lastStatus?.reason || "bridge_unavailable", kind: "unavailable" };
    }
    try {
      const result = await client.request("live.command.status", { callId: clean });
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message, kind: "unavailable" };
    }
  }

  return {
    connect,
    stop,
    onStatusChange,
    commandStatus,
    subscribePhone,
    phoneRequest,
    getStatus: () => lastStatus,
  };
}

module.exports = {
  createBridgeLiveHost,
  MAX_CACHED_OPEN_TURNS,
  MAX_CACHED_BYTES,
  MAX_CACHED_FRAMES,
  STATUS_CHANNEL,
  SUBSCRIBE_CHANNEL,
  UNSUBSCRIBE_CHANNEL,
  EVENT_CHANNEL,
  REQUEST_CHANNEL,
  RESET_OFFSETS_CHANNEL,
};
