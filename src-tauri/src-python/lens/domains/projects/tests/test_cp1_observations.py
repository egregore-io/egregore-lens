from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests import nerve_history_fixtures as fx


def test_git_created_after_initial_stat_but_listed_is_not_absent(tmp_path, monkeypatch):
    scan = nh._sorted_entries
    def listing(directory):
        if directory == tmp_path:
            (tmp_path / ".git").mkdir()
        return scan(directory)
    monkeypatch.setattr(nh, "_sorted_entries", listing)
    got = nh.inventory(tmp_path, runner=nh.GitRunner(tmp_path))
    assert got.state == "refused", (got.state, got.repository.repository)


def test_unborn_repo_reports_independent_inventory_failure(tmp_path, monkeypatch):
    fx.lens_made_unborn_repository(tmp_path)
    (tmp_path / "docs").mkdir(exist_ok=True)
    scan = nh._sorted_entries
    def listing(directory):
        if directory == tmp_path / "docs":
            raise PermissionError("listing unavailable")
        return scan(directory)
    monkeypatch.setattr(nh, "_sorted_entries", listing)
    got = nh.inventory(tmp_path, runner=nh.GitRunner(tmp_path))
    assert got.repository.repository == "lens"
    assert got.state == "refused" and got.reason, (got.state, got.reason)
