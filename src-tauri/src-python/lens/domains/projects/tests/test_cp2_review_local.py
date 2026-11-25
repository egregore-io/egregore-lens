import json
import errno
from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests import nerve_history_fixtures as fx

def test_stage_open_failure_does_not_claim_no_writes_with_leftover(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path)
    original = nh._open_dir_at
    def open_dir(fd, name):
        if name.startswith(nh.TEMPORARY_SIBLING_PREFIX):
            raise OSError(errno.EMFILE, "too many open files")
        return original(fd, name)
    monkeypatch.setattr(nh, "_open_dir_at", open_dir)
    result = nh.set_up_new(home, runner=nh.GitRunner(home))
    leftovers = list(home.glob(".git.lens-tmp-*"))
    assert result.status == "refused"
    assert not leftovers or (leftovers[0].name in result.reason and "nothing was written" not in result.reason)

def test_unavailable_identity_does_not_authorize_enrollment(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path)
    monkeypatch.setattr(nh, "_born_ns", lambda fd: None)
    runner = nh.GitRunner(home)
    result = nh.enroll(home, runner=runner, confirmed=True, digest=nh.inventory(home, runner=runner).digest)
    assert result.status == "refused" and not (home/".git").exists()

def test_empty_baseline_has_commit_level_provenance(tmp_path):
    home = fx.make_home(tmp_path, pages={})
    runner = nh.GitRunner(home)
    result = nh.enroll(home, runner=runner, confirmed=True, digest=nh.inventory(home, runner=runner).digest)
    assert result.status == "enrolled"
    ledger = home/".git/lens/ledger.jsonl"
    commits = {json.loads(line)["commit"] for line in ledger.read_text().splitlines()} if ledger.exists() else set()
    assert result.baseline_commit in commits

def test_final_check_requires_staged_baseline_ref(tmp_path, monkeypatch):
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    before = nh._before_publication
    def incomplete(home, home_fd, name, *args):
        (home/name/"refs/heads/main").unlink()
        return before(home, home_fd, name, *args)
    monkeypatch.setattr(nh, "_before_publication", incomplete)
    result = nh.enroll(home, runner=runner, confirmed=True, digest=nh.inventory(home, runner=runner).digest)
    assert result.status == "refused" and not (home/".git").exists()
