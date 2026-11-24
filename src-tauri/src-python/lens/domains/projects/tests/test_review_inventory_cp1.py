from dataclasses import dataclass

from lens.domains.projects import nerve_history as nh


def inspect(home):
    return nh.inventory(home, runner=nh.GitRunner(home))


def test_digest_binds_distinct_ignore_bytes_or_declines(tmp_path):
    ignore = tmp_path / ".gitignore"
    ignore.write_bytes(b"a" * (nh.MAX_PAGE_BYTES + 20))
    first = inspect(tmp_path)
    ignore.write_bytes(b"b" * (nh.MAX_PAGE_BYTES + 20))
    second = inspect(tmp_path)
    assert first.digest != second.digest or first.state == second.state == "refused"


def test_truncated_marker_is_not_enrollment(tmp_path):
    marker = tmp_path / ".git" / "lens" / "format"
    marker.parent.mkdir(parents=True)
    marker.write_text(nh.FORMAT_MARKER)
    assert inspect(tmp_path).state == "refused"


def test_linked_home_refused_before_repo_inspection(tmp_path, monkeypatch):
    real = tmp_path / "empty"
    real.mkdir()
    home = tmp_path / "visit"
    home.symlink_to(real, target_is_directory=True)
    calls = []
    def check(root):
        calls.append(root)
        return ("absent", None)
    monkeypatch.setattr(nh, "_repository_kind", check)
    assert inspect(home).state == "refused"
    assert not calls


def test_exact_limit_plus_empty_folder_is_complete(tmp_path):
    docs = tmp_path / "docs"
    docs.mkdir()
    (tmp_path / "reports").mkdir()
    for i in range(nh.MAX_INVENTORY_ENTRIES):
        (docs / f"p{i}.md").touch()
    result = inspect(tmp_path)
    assert not result.truncated and result.state == "not_enrolled"


def test_failed_directory_inventory_refuses(tmp_path, monkeypatch):
    docs = tmp_path / "docs"
    docs.mkdir()
    scan = nh._sorted_entries
    def fault(path):
        if path == docs:
            raise PermissionError("injected listing error")
        return scan(path)
    monkeypatch.setattr(nh, "_sorted_entries", fault)
    assert inspect(tmp_path).state == "refused"
