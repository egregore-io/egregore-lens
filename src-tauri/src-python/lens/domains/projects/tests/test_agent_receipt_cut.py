from lens.domains.projects.tests.test_nerve_history_capture import (
    PAGE, enrolled_home, fx, host_save, nh, _offline, _failing_fsync,
)


def test_offline_base_does_not_adopt_partial_published_during_read(tmp_path, monkeypatch):
    home, runner = enrolled_home(tmp_path)
    offline = _offline(home)
    baseline = nh.save_base(home, PAGE, runner=offline)
    real = nh._ledger_lines

    def concurrent_publish(repo):
        monkeypatch.setattr(nh, "_ledger_lines", real)
        with monkeypatch.context() as m:
            _failing_fsync(m, "/lens/ledger.jsonl")
            assert host_save(home, PAGE, "partial close", "one-save", runner).state == "partial"
        return real(repo)

    monkeypatch.setattr(nh, "_ledger_lines", concurrent_publish)
    seen = nh.save_base(home, PAGE, runner=offline)
    assert (seen.tip, seen.entry) == (baseline.tip, baseline.entry) or seen.source == "none"


def test_entry_closed_just_after_admission_returns_original_receipt(tmp_path, monkeypatch):
    home, runner = enrolled_home(tmp_path)
    admit = nh._admit
    closed = []

    def concurrent_drain(*args):
        result = admit(*args)
        closed.extend(nh.capture_pending(home, runner=runner))
        return result

    monkeypatch.setattr(nh, "_admit", concurrent_drain)
    result = host_save(home, PAGE, "saved once", "one-save", runner)
    assert closed[0].state == "recorded"
    assert result == closed[0]
