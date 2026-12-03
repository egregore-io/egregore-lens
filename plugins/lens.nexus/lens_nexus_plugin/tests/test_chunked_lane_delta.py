"""Pinned SDK pages contain indexed manifests; native fragment records are hidden.

Nexus integrations/pact-recorder/src/nexus_pact_recorder/{hook,pipeline}_history.py
_complete_entry verifies the exact fragment prefix before exposing the manifest.
The multiple-entry fixtures exercise the conservative path for other layouts.
"""

import pytest

from lens_nexus_plugin.gateway_recording import project_history
from lens_nexus_plugin.lane_history import latest_window, page_header, position
from lens_nexus_plugin.tests.test_gateway_recording import processing_page
from lens_nexus_plugin.tests.test_gateway_recording_hook import hook_page


@pytest.mark.parametrize("manifest", [hook_page, processing_page], ids=["hook", "processing"])
@pytest.mark.parametrize(("new", "page", "expected_reads"), [
    # T-946: the one-row probe settles a lone chunked manifest at the start of
    # the next revision; otherwise one full page follows and reaches the copy.
    ([(7, 2, True)], 80, [1]),
    ([(7, 0, False), (7, 3, True)], 80, [1, 7]),
    ([(7, 2, True), (7, 3, False)], 80, [1, 7]),
    ([(7, 2, True), (8, 2, True)], 80, [1, 7]),
    # Narrow pages walk back in full pages across chunked manifests and stop at
    # the first page that reaches the copy or the next revision's first row.
    ([(7, 2, True)], 2, [1]),
    ([(7, 0, False), (7, 3, True)], 1, [1, 1]),
    ([(7, 2, True), (7, 3, False)], 1, [1, 1]),
    ([(7, 2, True), (8, 2, True)], 1, [1, 1]),
    ([(7, 3, False), (8, 0, False)], 2, [1, 2]),
], ids=["single-manifest", "earlier-inline", "later-inline", "two-revisions",
        "single-manifest-narrow", "earlier-inline-one-row", "later-inline-one-row", "two-revisions-one-row",
        "page-crosses-copy"])
@pytest.mark.asyncio
async def test_changed_snapshot_reads_only_new_visible_manifests(manifest, new, page, expected_reads):
    held = [(rev, 0, False) for rev in range(1, 7)]
    records = held + new
    reads, cursor_ends = [], {}

    def snapshot(revision, entries):
        raw = manifest()
        raw["nativeVersion"]["revision"] = revision
        raw["records"] = []
        for rev, ordinal, chunked in entries:
            entry, = manifest(chunked=chunked)["records"]
            entry.update(revision=rev, ordinal=ordinal)
            entry["record"]["record_id"] = f"manifest-{rev}-{ordinal}"
            raw["records"].append(entry)
        first, last = records.index(entries[0]), records.index(entries[-1])
        before = f"opaque-before-{len(cursor_ends)}"
        cursor_ends[before] = first
        raw.update(before=before, after=f"opaque-after-{last}", has_before=first > 0,
                   has_after=last + 1 < len(records) and records[last + 1][0] <= revision)
        return project_history(raw, raw["binding"])

    old = page_header(snapshot(6, held))

    async def read(before, limit):
        end = len(records) if before is None else cursor_ends[before]
        entries = records[max(0, end - limit):end]
        reads.append([(rev, ordinal) for rev, ordinal, _ in entries])
        return snapshot(new[-1][0], entries)

    suffix, joined = await latest_window(read, old, page, max_catchup=None if page == 80 else 2000)
    assert [len(rows) for rows in reads] == expected_reads
    assert joined
    # The suffix is a contiguous run ending at the newest row; rows past the
    # copy head are exactly the new visible manifests, any older rows are the
    # copy's own newest rows (de-duplicated by callers).
    points = [position(row) for row in suffix["events"]]
    assert [point for point in points if point[0] > 6] == [point[:2] for point in new]
    assert [point for point in points if point[0] <= 6] == [point[:2] for point in held][len(held) - (len(points) - len(new)):]
    assert cursor_ends[suffix["cursors"]["before"]["row_id"]] == len(records) - len(points)
