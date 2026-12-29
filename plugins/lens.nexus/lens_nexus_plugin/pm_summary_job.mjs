/**
 * 20-minute PM summary job built on the Nexus SDK JobRunner contract.
 *
 * Replaces `pm-notice` without scraping agent messages or reading SQLite directly.
 * Summarizes only structured tickets, pull requests/changes, builds, and held
 * high-urgency attention items (from shadow-banned agents), ordered most important first.
 * Sends nothing when nothing is new.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const PM_SUMMARY_JOB_ID = 'pm-summary';
export const PM_SUMMARY_INTERVAL_MS = 20 * 60 * 1000;
export const DEFAULT_STANDING_THRESHOLD_MS = 30 * 60 * 1000;
export const MAX_ATTENTION_ITEMS_PER_SUMMARY = 50;
const RETAINED_GONE_ATTENTION_IDS = 500;

const CLOSED_STATUSES = new Set(['done', 'cancelled', 'canceled', 'archived']);

function formatAge(ms) {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  }
  return `${mins}m`;
}

function formatClock(ms) {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function cleanText(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed || fallback;
}

function normalizeTicket(raw) {
  const ref = cleanText(raw?.ref || raw?.id);
  if (!ref) return null;
  const status = cleanText(raw?.status, 'unknown').toLowerCase();
  const owner = cleanText(raw?.owner || raw?.assignee, 'unassigned');
  const reason = cleanText(raw?.reason || raw?.blockedReason || raw?.summary);
  const title = cleanText(raw?.title);
  const updatedAtMs = Number.isFinite(raw?.updatedAtMs) ? raw.updatedAtMs : 0;
  const standingSinceMs = Number.isFinite(raw?.standingSinceMs) ? raw.standingSinceMs : updatedAtMs;
  return { ref, status, owner, reason, title, updatedAtMs, standingSinceMs };
}

function normalizeChange(raw) {
  const key = cleanText(raw?.key || raw?.id);
  if (!key) return null;
  const state = cleanText(raw?.state || raw?.status, 'open').toLowerCase();
  const verdict = cleanText(raw?.verdict).toLowerCase();
  const actor = cleanText(raw?.actor || raw?.reviewer || raw?.builder, 'unknown');
  const ticket = cleanText(raw?.ticket);
  const title = cleanText(raw?.title || raw?.summary);
  const reason = cleanText(raw?.reason);
  const headSha = cleanText(raw?.headSha);
  return { key, state, verdict, actor, ticket, title, reason, headSha };
}

function normalizeBuild(raw) {
  const id = cleanText(raw?.id || raw?.key);
  if (!id) return null;
  const state = cleanText(raw?.state || raw?.status, 'unknown').toLowerCase();
  const ticket = cleanText(raw?.ticket);
  const label = cleanText(raw?.label || id);
  const owner = cleanText(raw?.owner, 'unknown');
  const reason = cleanText(raw?.reason || raw?.error);
  const startedAtMs = Number.isFinite(raw?.startedAtMs) ? raw.startedAtMs : 0;
  return { id, state, ticket, label, owner, reason, startedAtMs };
}

function normalizeAttention(raw) {
  const id = cleanText(raw?.id);
  if (!id) return null;
  return {
    id,
    from: cleanText(raw?.from, 'unknown'),
    reason: cleanText(raw?.reason, 'no reason given'),
    line: cleanText(raw?.line || raw?.summary || raw?.body, 'wanted attention'),
    link: cleanText(raw?.link),
  };
}

function emptyCursorState(nowMs) {
  return {
    version: 1,
    lastSummaryAtMs: nowMs,
    tickets: {},
    changes: {},
    builds: {},
    reportedAttentionIds: [],
  };
}

/**
 * Compute one prioritized PM summary from structured tickets, changes, builds,
 * and held shadow-ban attention items. Returns `{ body: null, nextState }` when
 * there is nothing new to report.
 */
export function buildPmSummary({
  tickets = [],
  changes = [],
  builds = [],
  attention = [],
  previousState = null,
  nowMs = Date.now(),
  standingThresholdMs = DEFAULT_STANDING_THRESHOLD_MS,
  maxAttentionPerSummary = MAX_ATTENTION_ITEMS_PER_SUMMARY,
} = {}) {
  const prev = previousState && typeof previousState === 'object'
    ? {
        version: 1,
        lastSummaryAtMs: Number.isFinite(previousState.lastSummaryAtMs)
          ? previousState.lastSummaryAtMs
          : nowMs - PM_SUMMARY_INTERVAL_MS,
        tickets: previousState.tickets && typeof previousState.tickets === 'object' ? previousState.tickets : {},
        changes: previousState.changes && typeof previousState.changes === 'object' ? previousState.changes : {},
        builds: previousState.builds && typeof previousState.builds === 'object' ? previousState.builds : {},
        reportedAttentionIds: Array.isArray(previousState.reportedAttentionIds)
          ? previousState.reportedAttentionIds
          : [],
      }
    : emptyCursorState(nowMs - PM_SUMMARY_INTERVAL_MS);

  const hasBaseline = Boolean(previousState && typeof previousState === 'object');
  const prevReportedSet = new Set(prev.reportedAttentionIds);
  const liveAttentionIds = new Set();
  const nextTickets = {};
  const nextChanges = {};
  const nextBuilds = {};
  const newlyReportedAttentionIds = [];
  let deferredAttentionCount = 0;

  const wantedAttentionLines = [];
  const readyLines = [];
  const standingLines = [];
  const movingLines = [];

  const attentionCap = Number.isFinite(maxAttentionPerSummary) && maxAttentionPerSummary > 0
    ? Math.floor(maxAttentionPerSummary)
    : MAX_ATTENTION_ITEMS_PER_SUMMARY;
  const seenInBatch = new Set();
  for (const item of attention) {
    const entry = normalizeAttention(item);
    if (!entry) continue;
    liveAttentionIds.add(entry.id);
    if (prevReportedSet.has(entry.id) || seenInBatch.has(entry.id)) continue;
    seenInBatch.add(entry.id);
    if (wantedAttentionLines.length >= attentionCap) {
      deferredAttentionCount += 1;
      continue;
    }
    newlyReportedAttentionIds.push(entry.id);
    const linkPart = entry.link ? ` (${entry.link})` : '';
    wantedAttentionLines.push(`- ${entry.from}: ${entry.reason} — ${entry.line}${linkPart}`);
  }
  if (deferredAttentionCount > 0) {
    wantedAttentionLines.push(`- (${deferredAttentionCount} more item(s) deferred to the next summary)`);
  }

  // Keep every reported ID that is still live in the snapshot so unchanged sets
  // of >500 items never re-trigger summaries, plus a bounded tail of gone IDs.
  const retainedLive = prev.reportedAttentionIds.filter((id) => liveAttentionIds.has(id));
  const retainedGone = prev.reportedAttentionIds
    .filter((id) => !liveAttentionIds.has(id))
    .slice(-RETAINED_GONE_ATTENTION_IDS);
  const nextAttentionIds = [...new Set([...retainedGone, ...retainedLive, ...newlyReportedAttentionIds])];

  for (const raw of tickets) {
    const t = normalizeTicket(raw);
    if (!t) continue;
    const old = prev.tickets[t.ref];
    const open = !CLOSED_STATUSES.has(t.status);
    const statusChanged = hasBaseline ? (!old || old.status !== t.status) : false;
    const ownerChanged = hasBaseline && old ? old.owner !== t.owner : false;
    const reasonChanged = hasBaseline && old ? old.reason !== t.reason : false;
    const sinceMs = old && !statusChanged && Number.isFinite(old.sinceMs)
      ? old.sinceMs
      : (t.standingSinceMs > 0 ? t.standingSinceMs : nowMs);

    nextTickets[t.ref] = {
      status: t.status,
      owner: t.owner,
      reason: t.reason,
      sinceMs,
      reportedStanding: old && !statusChanged ? Boolean(old.reportedStanding) : false,
    };

    if (statusChanged || ownerChanged || reasonChanged) {
      const why = t.reason ? ` (${t.reason})` : '';
      const transition = old && old.status !== t.status ? `${old.status} -> ${t.status}` : t.status;
      movingLines.push(`- ${t.ref} (${t.owner}): ${transition}${why}`);
    }

    if (open && t.status === 'in_review' && (!old || statusChanged)) {
      readyLines.push(`- ${t.ref} (${t.owner}): ready for review${t.title ? ` — ${t.title}` : ''}`);
    }

    if (open && (t.status === 'blocked' || t.status === 'in_progress' || t.status === 'in_review')) {
      const ageMs = nowMs - sinceMs;
      const shouldReportStanding = t.status === 'blocked'
        ? (!nextTickets[t.ref].reportedStanding || reasonChanged || statusChanged)
        : (ageMs >= standingThresholdMs && !nextTickets[t.ref].reportedStanding);
      if (shouldReportStanding) {
        const why = t.reason ? ` — ${t.reason}` : '';
        standingLines.push(`- ${t.ref} (${t.owner}): ${t.status} for ${formatAge(ageMs)}${why}`);
        nextTickets[t.ref].reportedStanding = true;
      }
    }
  }

  for (const raw of changes) {
    const ch = normalizeChange(raw);
    if (!ch) continue;
    const old = prev.changes[ch.key];
    nextChanges[ch.key] = {
      state: ch.state,
      verdict: ch.verdict,
      headSha: ch.headSha,
    };
    const changed = hasBaseline && (!old || old.state !== ch.state || old.verdict !== ch.verdict || old.headSha !== ch.headSha);
    if (!changed) continue;
    const refLabel = ch.ticket ? `${ch.ticket} / ${ch.key}` : ch.key;
    const detail = ch.verdict || ch.state;
    const why = ch.reason ? ` (${ch.reason})` : '';
    if (ch.verdict === 'pass' && ch.state !== 'merged') {
      readyLines.push(`- ${refLabel} (${ch.actor}): approved and ready to merge${why}`);
    } else {
      movingLines.push(`- ${refLabel} (${ch.actor}): ${detail}${why}`);
    }
  }

  for (const raw of builds) {
    const b = normalizeBuild(raw);
    if (!b) continue;
    const old = prev.builds[b.id];
    nextBuilds[b.id] = { state: b.state, reason: b.reason };
    const changed = hasBaseline && (!old || old.state !== b.state);
    const refLabel = b.ticket ? `${b.ticket} / ${b.label}` : b.label;
    if (changed && (b.state === 'failed' || b.state === 'error')) {
      standingLines.push(`- ${refLabel} (${b.owner}): build failed${b.reason ? ` — ${b.reason}` : ''}`);
    } else if (changed && (b.state === 'succeeded' || b.state === 'passed' || b.state === 'green')) {
      readyLines.push(`- ${refLabel} (${b.owner}): build green`);
    } else if (changed) {
      movingLines.push(`- ${refLabel} (${b.owner}): build ${b.state}`);
    }
  }

  const nextState = {
    version: 1,
    lastSummaryAtMs: nowMs,
    tickets: nextTickets,
    changes: nextChanges,
    builds: nextBuilds,
    reportedAttentionIds: nextAttentionIds,
  };

  const sections = [];
  if (wantedAttentionLines.length > 0) {
    sections.push(`Wanted your attention:\n${wantedAttentionLines.join('\n')}`);
  }
  if (readyLines.length > 0) {
    sections.push(`Ready for next step:\n${readyLines.join('\n')}`);
  }
  if (standingLines.length > 0) {
    sections.push(`Standing:\n${standingLines.join('\n')}`);
  }
  if (movingLines.length > 0) {
    sections.push(`Moving:\n${movingLines.join('\n')}`);
  }

  if (sections.length === 0) {
    return { body: null, nextState };
  }

  const windowLabel = `${formatClock(prev.lastSummaryAtMs)}-${formatClock(nowMs)} UTC`;
  return {
    body: `PM summary (${windowLabel}):\n\n${sections.join('\n\n')}`,
    nextState,
  };
}

export async function loadJsonState(filePath) {
  if (!filePath) return null;
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function saveJsonStateAtomic(filePath, state) {
  if (!filePath) return;
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

/**
 * Create a JobRunner-compatible 20-minute PM summary job definition.
 *
 * `loadSnapshot({ nowMs, previousState })` returns `{ tickets, changes, builds, attention }`.
 * State advances only after `ctx.send()` succeeds, so retries keep the same
 * idempotency key and never drop items on transient Nexus failures.
 */
export function createPmSummaryJob({
  target,
  owner = null,
  loadSnapshot,
  stateFile = null,
  intervalMs = PM_SUMMARY_INTERVAL_MS,
  standingThresholdMs = DEFAULT_STANDING_THRESHOLD_MS,
  maxAttentionPerSummary = MAX_ATTENTION_ITEMS_PER_SUMMARY,
  jobId = PM_SUMMARY_JOB_ID,
} = {}) {
  if (!target || typeof target !== 'object') {
    throw new TypeError('createPmSummaryJob requires a notification or DM target');
  }
  if (typeof loadSnapshot !== 'function') {
    throw new TypeError('createPmSummaryJob requires a loadSnapshot({ nowMs, previousState }) function');
  }

  let memoryState = null;

  const readState = async () => (stateFile ? await loadJsonState(stateFile) : memoryState);
  const writeState = async (state) => {
    if (stateFile) {
      await saveJsonStateAtomic(stateFile, state);
    } else {
      memoryState = state;
    }
  };

  return {
    id: jobId,
    intervalMs,
    owner,
    async run(ctx) {
      const stored = await readState();
      const slotKey = typeof ctx.idempotencyKey === 'string' && ctx.idempotencyKey ? ctx.idempotencyKey : null;

      // If this slot already committed after ctx.send() succeeded but JobRunner failed
      // to persist its own completion marker, skip replay so new items wait for the next slot.
      if (slotKey && stored && typeof stored === 'object' && stored.lastCompletedKey === slotKey) {
        return { skip: true };
      }

      const pending = stored && typeof stored === 'object' && stored.pending && typeof stored.pending === 'object'
        ? stored.pending
        : null;

      // Replay the exact persisted body and matching cursor on retry so a lost ack
      // plus a changed snapshot can never dedupe-drop unseen items.
      if (pending && typeof pending.body === 'string' && pending.nextState && typeof pending.nextState === 'object') {
        await ctx.send(target, pending.body);
        await writeState({ ...pending.nextState, pending: null, lastCompletedKey: slotKey ?? pending.slotKey ?? null });
        return { skip: true };
      }

      const previousState = stored && typeof stored === 'object'
        ? { ...stored, pending: null }
        : null;
      const snapshot = (await loadSnapshot({ nowMs: ctx.nowMs, previousState })) ?? {};
      const { body, nextState } = buildPmSummary({
        tickets: snapshot.tickets ?? [],
        changes: snapshot.changes ?? [],
        builds: snapshot.builds ?? [],
        attention: snapshot.attention ?? [],
        previousState,
        nowMs: ctx.nowMs,
        standingThresholdMs,
        maxAttentionPerSummary,
      });

      if (body) {
        await writeState({ ...(previousState ?? {}), pending: { body, nextState, slotKey } });
        await ctx.send(target, body);
        await writeState({ ...nextState, pending: null, lastCompletedKey: slotKey });
      } else {
        await writeState({
          ...nextState,
          pending: null,
          lastCompletedKey: stored && typeof stored === 'object' ? (stored.lastCompletedKey ?? null) : null,
        });
      }
      return { skip: true };
    },
  };
}
