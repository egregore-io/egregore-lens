import errno
import pytest
from lens.domains.projects import nerve_history as nh


@pytest.mark.parametrize("later", ["overflow", "inspection_error"])
def test_positive_git_sighting_survives_an_independent_refusal(tmp_path, monkeypatch, later):
    home = tmp_path / "project"
    docs = home / "docs"
    docs.mkdir(parents=True)
    scan = nh._sorted_entries
    def listing(directory):
        if directory == home:
            (home / ".git").mkdir()
        return scan(directory)
    monkeypatch.setattr(nh, "_sorted_entries", listing)
    if later == "overflow":
        monkeypatch.setattr(nh, "MAX_INVENTORY_ENTRIES", 1)
        (docs / "a.md").write_text("a")
        (docs / "b.md").write_text("b")
    else:
        original = nh._open_dir_at
        def open_directory(fd, name):
            if name == "docs":
                raise OSError(errno.EIO, "injected")
            return original(fd, name)
        monkeypatch.setattr(nh, "_open_dir_at", open_directory)
    got = nh.inventory(home, runner=nh.GitRunner(home))
    assert got.state == "refused"
    assert got.repository.repository == "unknown", (got.reason,got.repository.repository)
