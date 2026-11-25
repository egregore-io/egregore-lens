from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests import nerve_history_fixtures as fx

def test_truncated_baseline_object_does_not_publish(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path, pages={"docs/a.md": "one approved page\n"})
    runner = nh.GitRunner(home)
    digest = nh.inventory(home, runner=runner).digest
    before = nh._prove_stage
    def damaged(runner, home, home_fd, stage, repository_id, baseline):
        oid = baseline.rows[0][2]
        blob = home / stage.name / "objects" / oid[:2] / oid[2:]
        blob.chmod(0o600)
        blob.write_bytes(b"")
        return before(runner, home, home_fd, stage, repository_id, baseline)
    monkeypatch.setattr(nh, "_prove_stage", damaged)
    result = nh.enroll(home, runner=runner, confirmed=True, digest=digest)
    assert (result.status, (home / ".git").exists()) == ("refused", False)

def test_broken_main_is_not_unborn(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path, pages={})
    before = nh._prove_stage
    def damaged(runner, home, home_fd, stage, repository_id, baseline):
        (home / stage.name / "refs/heads/main").touch()
        return before(runner, home, home_fd, stage, repository_id, baseline)
    monkeypatch.setattr(nh, "_prove_stage", damaged)
    result = nh.set_up_new(home, runner=nh.GitRunner(home))
    print(result)
    assert (result.status, (home / ".git").exists()) == ("refused", False)

def test_setup_receipt_path_is_absent(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path, pages={})
    before = nh._prove_stage
    def damaged(runner, home, home_fd, stage, repository_id, baseline):
        (home / stage.name / "lens/ledger.jsonl").mkdir()
        return before(runner, home, home_fd, stage, repository_id, baseline)
    monkeypatch.setattr(nh, "_prove_stage", damaged)
    result = nh.set_up_new(home, runner=nh.GitRunner(home))
    assert (result.status, (home / ".git").exists()) == ("refused", False)
