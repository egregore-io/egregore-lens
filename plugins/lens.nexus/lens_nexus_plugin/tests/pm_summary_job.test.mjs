import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  PM_SUMMARY_INTERVAL_MS,
  buildPmSummary,
  createPmSummaryJob,
} from '../pm_summary_job.mjs';

function loadSdkJobRunner() {
  const sdkRoot = process.env.NEXUS_SDK_JOB_RUNNER_PATH;
  if (sdkRoot) {
    return import(pathToFileURL(sdkRoot).href);
  }
  return import('@egregore/nexus-sdk/job-runner');
}

describe('pm_summary_job', () => {
  it('orders sections most-important-first and omits empty runs quietly', () => {
    const baseMs = Date.UTC(2026, 11, 29, 9, 0, 0);
    const first = buildPmSummary({
      nowMs: baseMs,
      tickets: [
        { ref: 'T-1', status: 'in_progress', owner: 'builder', title: 'Core fix', standingSinceMs: baseMs - 40 * 60_000 },
        { ref: 'T-2', status: 'blocked', owner: 'builder', reason: 'waiting on cert', standingSinceMs: baseMs - 15 * 60_000 },
      ],
      changes: [{ key: 'pr-10', state: 'open', verdict: '', actor: 'builder', ticket: 'T-1' }],
      builds: [{ id: 'b-1', state: 'running', ticket: 'T-1', label: 'linux-ci', owner: 'builder' }],
      attention: [],
    });

    // Blocked ticket shows under Standing immediately; stale in_progress shows too.
    assert.ok(first.body);
    assert.match(first.body, /Standing:/);
    assert.match(first.body, /T-2 \(builder\): blocked for 15m — waiting on cert/);
    assert.match(first.body, /T-1 \(builder\): in_progress for 40m/);

    // Same snapshot again with no changes produces no summary.
    const quiet = buildPmSummary({
      nowMs: baseMs + PM_SUMMARY_INTERVAL_MS,
      previousState: first.nextState,
      tickets: [
        { ref: 'T-1', status: 'in_progress', owner: 'builder', title: 'Core fix', standingSinceMs: baseMs - 40 * 60_000 },
        { ref: 'T-2', status: 'blocked', owner: 'builder', reason: 'waiting on cert', standingSinceMs: baseMs - 15 * 60_000 },
      ],
      changes: [{ key: 'pr-10', state: 'open', verdict: '', actor: 'builder', ticket: 'T-1' }],
      builds: [{ id: 'b-1', state: 'running', ticket: 'T-1', label: 'linux-ci', owner: 'builder' }],
      attention: [],
    });
    assert.equal(quiet.body, null);

    // Next run adds all four sections in strict priority order.
    const rich = buildPmSummary({
      nowMs: baseMs + 2 * PM_SUMMARY_INTERVAL_MS,
      previousState: quiet.nextState,
      tickets: [
        { ref: 'T-1', status: 'in_review', owner: 'rev', title: 'Core fix' },
        { ref: 'T-2', status: 'blocked', owner: 'builder', reason: 'still waiting on cert', standingSinceMs: baseMs - 15 * 60_000 },
      ],
      changes: [{ key: 'pr-10', state: 'open', verdict: 'pass', actor: 'rev', ticket: 'T-1' }],
      builds: [{ id: 'b-1', state: 'succeeded', ticket: 'T-1', label: 'linux-ci', owner: 'builder' }],
      attention: [
        { id: 'att-1', from: 'scout', reason: 'release blocked', line: 'Cert expires tonight', link: 'lens://ticket/T-2' },
      ],
    });
    assert.ok(rich.body);
    const idxAtt = rich.body.indexOf('Wanted your attention:');
    const idxReady = rich.body.indexOf('Ready for next step:');
    const idxStand = rich.body.indexOf('Standing:');
    const idxMove = rich.body.indexOf('Moving:');
    assert.ok(idxAtt >= 0 && idxReady > idxAtt && idxStand > idxReady && idxMove > idxStand);
    assert.match(rich.body, /scout: release blocked — Cert expires tonight \(lens:\/\/ticket\/T-2\)/);
  });

  it('retries transient failure on same idempotency key and does not drop state across restarts', async (t) => {
    let sdk;
    try {
      sdk = await loadSdkJobRunner();
    } catch {
      t.skip('NEXUS_SDK_JOB_RUNNER_PATH / @egregore/nexus-sdk not installed in this environment');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'pm-summary-job-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'pm-summary-state.json');
    const runnerStore = new sdk.FileJobStateStore(join(dir, 'runner-state.json'));

    let nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
    let failSend = true;
    const sent = [];
    const client = {
      messaging: {
        dm: async () => ({ messageId: 'm_unused' }),
        dmById: async () => ({ messageId: 'm_unused' }),
      },
      notifications: {
        send: async (payload) => {
          sent.push(payload);
          if (failSend) {
            throw new Error('gateway temporarily unavailable');
          }
          return { notificationId: `ntf_${sent.length}` };
        },
      },
    };

    const makeRunner = () => {
      const r = sdk.createJobRunner({ client, stateStore: runnerStore, clock: () => nowMs });
      r.register(
        createPmSummaryJob({
          target: { kind: 'name', name: 'pm' },
          owner: { kind: 'name', name: 'operator' },
          stateFile,
          loadSnapshot: async () => ({
            tickets: [{ ref: 'T-5', status: 'in_review', owner: 'rev', title: 'Check patch' }],
            attention: [{ id: 'att-9', from: 'agent', reason: 'shadow-banned high', line: 'Needs look', link: 'lens://ticket/T-5' }],
          }),
        }),
      );
      return r;
    };

    const runner1 = makeRunner();
    await runner1.load();
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await runner1.tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /Wanted your attention:/);

    // Retry succeeds with the EXACT same idempotencyKey and advances stateFile.
    failSend = false;
    nowMs += 30_000;
    await runner1.tick();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].idempotencyKey, sent[0].idempotencyKey);

    // New runner instance after restart sees nothing new and stays quiet.
    const runner2 = makeRunner();
    await runner2.load();
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await runner2.tick();
    assert.equal(sent.length, 2);
  });

  it('replays pending body across lost ack and changed snapshot, then reports new item next slot', async (t) => {
    let sdk;
    try {
      sdk = await loadSdkJobRunner();
    } catch {
      t.skip('NEXUS_SDK_JOB_RUNNER_PATH / @egregore/nexus-sdk not installed in this environment');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'pm-summary-lost-ack-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'pm-summary-state.json');
    const runnerStore = new sdk.FileJobStateStore(join(dir, 'runner-state.json'));

    let nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);
    let failSend = true;
    let items = [{ id: 'att-a', from: 'scout', reason: 'r1', line: 'Item A' }];
    const sent = [];
    const client = {
      messaging: {
        dm: async () => ({ messageId: 'm_unused' }),
        dmById: async () => ({ messageId: 'm_unused' }),
      },
      notifications: {
        send: async (payload) => {
          sent.push(payload);
          if (failSend) {
            throw new Error('ack lost after server accepted');
          }
          return { notificationId: `ntf_${sent.length}` };
        },
      },
    };

    const makeRunner = () => {
      const r = sdk.createJobRunner({ client, stateStore: runnerStore, clock: () => nowMs });
      r.register(
        createPmSummaryJob({
          target: { kind: 'name', name: 'pm' },
          owner: { kind: 'name', name: 'operator' },
          stateFile,
          loadSnapshot: async () => ({ attention: items }),
        }),
      );
      return r;
    };

    const runner1 = makeRunner();
    await runner1.load();
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await runner1.tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /Item A/);
    assert.doesNotMatch(sent[0].body, /Item B/);

    // Snapshot now adds B while A's retry happens after a process restart.
    items = [
      { id: 'att-a', from: 'scout', reason: 'r1', line: 'Item A' },
      { id: 'att-b', from: 'scout', reason: 'r2', line: 'Item B' },
    ];
    failSend = false;

    const runner2 = makeRunner();
    await runner2.load();
    nowMs += 30_000;
    await runner2.tick();
    assert.equal(sent.length, 2);
    // Exact replay of A with the same idempotencyKey — B is NOT mixed in or marked reported.
    assert.equal(sent[1].idempotencyKey, sent[0].idempotencyKey);
    assert.equal(sent[1].body, sent[0].body);

    // Next interval reports B cleanly.
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await runner2.tick();
    assert.equal(sent.length, 3);
    assert.match(sent[2].body, /Item B/);
    assert.doesNotMatch(sent[2].body, /Item A/);
    assert.notEqual(sent[2].idempotencyKey, sent[0].idempotencyKey);
  });

  it('bounds attention output without dropping deferred items and stays quiet once 501 items are reported', () => {
    const baseMs = Date.UTC(2026, 11, 29, 11, 0, 0);
    const many = Array.from({ length: 501 }, (_, i) => ({
      id: `att-${i}`,
      from: 'agent',
      reason: 'r',
      line: `Line ${i}`,
    }));

    let state = null;
    let runs = 0;
    let lastBody = null;
    while (runs < 20) {
      const res = buildPmSummary({
        nowMs: baseMs + runs * PM_SUMMARY_INTERVAL_MS,
        previousState: state,
        attention: many,
      });
      state = res.nextState;
      lastBody = res.body;
      runs += 1;
      if (!res.body) break;
      const lines = res.body.split('\n').filter((l) => l.startsWith('- agent:'));
      assert.ok(lines.length <= 50, `expected bounded output <=50, got ${lines.length}`);
    }
    // 501 items at 50/run => 11 summary runs + 1 quiet run = 12 runs total.
    assert.equal(lastBody, null);
    assert.equal(runs, 12);

    // One more run with the exact same 501 items remains completely quiet.
    const repeat = buildPmSummary({
      nowMs: baseMs + runs * PM_SUMMARY_INTERVAL_MS,
      previousState: state,
      attention: many,
    });
    assert.equal(repeat.body, null);
  });

  it('skips replayed slot when JobRunner fails to persist completion after send, then delivers B next slot', async (t) => {
    let sdk;
    try {
      sdk = await loadSdkJobRunner();
    } catch {
      t.skip('NEXUS_SDK_JOB_RUNNER_PATH / @egregore/nexus-sdk not installed in this environment');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'pm-summary-runner-save-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'pm-summary-state.json');
    const runnerFile = join(dir, 'runner-state.json');
    const realStore = new sdk.FileJobStateStore(runnerFile);

    let nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    let sentCount = 0;
    let failNextSaveAfterSend = true;
    let items = [{ id: 'att-a', from: 'scout', reason: 'r1', line: 'Item A' }];
    const sent = [];

    const flakyStore = {
      load: () => realStore.load(),
      save: async (snapshot) => {
        if (failNextSaveAfterSend && sentCount === 1) {
          failNextSaveAfterSend = false;
          throw new Error('disk full saving job runner completion');
        }
        return realStore.save(snapshot);
      },
    };

    const client = {
      messaging: {
        dm: async () => ({ messageId: 'm_unused' }),
        dmById: async () => ({ messageId: 'm_unused' }),
      },
      notifications: {
        send: async (payload) => {
          sentCount += 1;
          sent.push(payload);
          return { notificationId: `ntf_${sentCount}` };
        },
      },
    };

    const makeRunner = (store) => {
      const r = sdk.createJobRunner({ client, stateStore: store, clock: () => nowMs });
      r.register(
        createPmSummaryJob({
          target: { kind: 'name', name: 'pm' },
          owner: { kind: 'name', name: 'operator' },
          stateFile,
          loadSnapshot: async () => ({ attention: items }),
        }),
      );
      return r;
    };

    // Slot 1 sends A and commits stateFile (with lastCompletedKey), then JobRunner fails saving completion.
    const runner1 = makeRunner(flakyStore);
    await runner1.load();
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await assert.rejects(() => runner1.tick(), /disk full saving job runner completion/);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /Item A/);
    const keyA = sent[0].idempotencyKey;

    // Restart with a healthy runner store and snapshot containing B.
    // JobRunner retries slot 1 with A's key, which must be skipped without sending B under A's key.
    items = [
      { id: 'att-a', from: 'scout', reason: 'r1', line: 'Item A' },
      { id: 'att-b', from: 'scout', reason: 'r2', line: 'Item B' },
    ];
    const runner2 = makeRunner(new sdk.FileJobStateStore(runnerFile));
    await runner2.load();
    nowMs += 30_000;
    await runner2.tick();
    assert.equal(sent.length, 1);

    // Next scheduled slot delivers B cleanly under a new key.
    nowMs += PM_SUMMARY_INTERVAL_MS;
    await runner2.tick();
    assert.equal(sent.length, 2);
    assert.match(sent[1].body, /Item B/);
    assert.doesNotMatch(sent[1].body, /Item A/);
    assert.notEqual(sent[1].idempotencyKey, keyA);
  });
});
