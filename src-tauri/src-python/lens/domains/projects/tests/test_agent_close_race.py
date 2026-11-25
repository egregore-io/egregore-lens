from lens.domains.projects.tests.test_nerve_history_capture import PAGE, enrolled_home, host_save, nh, fx, save_lines
import shutil


def test_second_publisher_cannot_use_the_snapshot_of_a_now_closed_entry(tmp_path, monkeypatch):
    home, runner = enrolled_home(tmp_path)
    text = (home / PAGE).read_bytes()
    original = nh._exclusion
    competing = []

    def second_publisher_closes_before_first_takes_lock(repo):
        monkeypatch.setattr(nh, "_exclusion", original)
        competing.extend(nh.capture_pending(home, runner=runner))
        return original(repo)

    monkeypatch.setattr(nh, "_exclusion", second_publisher_closes_before_first_takes_lock)
    first = host_save(home, PAGE, text, "act-unchanged", runner)
    assert [o.state for o in competing] == ["recorded"]
    assert first.commit == competing[0].commit and len(save_lines(home)) == 1, (
        first, competing, fx.home_git(home, "log", "--format=%h %s"), save_lines(home))


def test_replacement_at_same_home_never_receives_old_publish(tmp_path, monkeypatch):
    home, runner = enrolled_home(tmp_path)
    parked = tmp_path / "parked-original"
    old_head = fx.home_git(home, "rev-parse", "HEAD")
    move = nh._move_ref

    def substitute_after_prepare(*args):
        home.rename(parked)
        shutil.copytree(parked, home)
        return move(*args)

    monkeypatch.setattr(nh, "_move_ref", substitute_after_prepare)
    outcome = host_save(home, PAGE, b"# distinct new bytes\n", "act-replaced-home", runner)
    assert fx.home_git(home, "rev-parse", "HEAD") == old_head, (
        outcome, fx.home_git(parked, "rev-parse", "HEAD"), save_lines(parked))
