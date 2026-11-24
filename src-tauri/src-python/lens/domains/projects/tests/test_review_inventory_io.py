import errno
import os

from lens.domains.projects import nerve_history as nh


def inventory(home):
    return nh.inventory(home, runner=nh.GitRunner(home))


def test_dir_open_failure_is_not_an_exclusion(tmp_path, monkeypatch):
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "keep.md").write_text("hello")
    real = nh._open_dir_at
    def delayed(fd, name):
        if name == "docs":
            raise PermissionError(errno.EACCES, "no directory open")
        return real(fd, name)
    monkeypatch.setattr(nh, "_open_dir_at", delayed)
    result = inventory(tmp_path)
    assert result.state == "refused", (result.state, result.excluded)


def test_io_error_checking_git_is_not_its_absence(tmp_path, monkeypatch):
    (tmp_path / ".git").mkdir()
    real = os.stat
    def stat(path, *a, **kwargs):
        if path == ".git" and kwargs.get("dir_fd") is not None:
            raise OSError(errno.EIO, "unavailable")
        return real(path, *a, **kwargs)
    monkeypatch.setattr(os, "stat", stat)
    result = inventory(tmp_path)
    assert result.state == "refused", (result.state, result.repository)
