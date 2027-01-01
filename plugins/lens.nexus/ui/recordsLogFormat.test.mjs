import assert from "node:assert/strict";
import test from "node:test";
import { describeLastArchiveRun, formatArchiveWhen } from "./recordsLogFormat.mjs";

const local = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

test("formatArchiveWhen uses calendar day boundaries instead of elapsed 24h", () => {
  // Ref: Dec 31, 14:00
  const afternoon = local(2026, 12, 31, 14, 0);
  assert.equal(formatArchiveWhen(local(2026, 12, 31, 3, 10), afternoon), "Last night, 03:10");
  assert.equal(formatArchiveWhen(local(2026, 12, 31, 13, 55), afternoon), "Today, 13:55");
  assert.equal(formatArchiveWhen(local(2026, 12, 30, 3, 10), afternoon), "Yesterday, 03:10");
  assert.equal(formatArchiveWhen(local(2026, 12, 28, 3, 10), afternoon), "3 nights ago");

  // Ref: Jan 1, 02:00 — Dec 31 03:10 (22h50m earlier) is Yesterday, NOT Last night
  const nextNight = local(2027, 1, 1, 2, 0);
  assert.equal(formatArchiveWhen(local(2026, 12, 31, 3, 10), nextNight), "Yesterday, 03:10");
});

test("describeLastArchiveRun names real failure time and shows only last successful run on the right", () => {
  const now = local(2026, 12, 31, 14, 0);

  // Retry failed a minute ago, last good run was 2 nights ago
  const retryFail = describeLastArchiveRun(
    { atMs: local(2026, 12, 31, 13, 59), ok: false, error: "the disk is full", archivedRows: 0 },
    local(2026, 12, 29, 3, 10),
    now,
  );
  assert.equal(retryFail.failed, true);
  assert.equal(
    retryFail.text,
    "Today, 13:59 it failed: the disk is full. Nothing was lost, the entries are still in the log.",
  );
  assert.equal(retryFail.value, "2 nights ago");

  // Failure when no previous successful run is reported -> omit right-hand value
  const failNoPrior = describeLastArchiveRun(
    { atMs: local(2026, 12, 28, 3, 10), ok: false, error: "disk full", archivedRows: 0 },
    null,
    now,
  );
  assert.equal(failNoPrior.value, null);
  assert.match(failNoPrior.text, /^3 nights ago it failed: disk full\./);
});

test("describeLastArchiveRun reports actual entry counts instead of hardcoding one day", () => {
  const now = local(2026, 12, 31, 14, 0);
  assert.equal(
    describeLastArchiveRun({ atMs: local(2026, 12, 31, 3, 10), ok: true, archivedRows: 0 }, null, now).text,
    "No older entries needed archiving.",
  );
  assert.equal(
    describeLastArchiveRun({ atMs: local(2026, 12, 31, 3, 10), ok: true, archivedRows: 1 }, null, now).text,
    "1 entry went into the archive.",
  );
  assert.equal(
    describeLastArchiveRun({ atMs: local(2026, 12, 31, 3, 10), ok: true, archivedRows: 42 }, null, now).text,
    "42 entries went into the archive.",
  );
  assert.equal(
    describeLastArchiveRun({ atMs: local(2026, 12, 31, 3, 10), ok: true }, null, now).text,
    "",
  );
});
