import ctypes
import errno
import importlib.util
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("cp2identity_nh", Path(__file__).resolve().parents[6]/"src-tauri/src-python/lens/domains/projects/nerve_history.py")
nh = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = nh
spec.loader.exec_module(nh)

def home(tmp_path):
    h = tmp_path/"home"
    (h/"docs").mkdir(parents=True)
    return h

def test_statx_eio_refuses(tmp_path, monkeypatch):
    h = home(tmp_path)
    def io_failure(*args):
        ctypes.set_errno(errno.EIO)
        return -1
    monkeypatch.setattr(nh, "_c_library", lambda: SimpleNamespace(statx=io_failure))
    got = nh.inventory(h, runner=nh.GitRunner(h))
    assert got.state == "refused", got.state

def test_normal_review_mode_and_identical_copy(tmp_path):
    h = home(tmp_path)
    page = h/"docs"/"page.md"
    page.write_text("hello\n")
    runner = nh.GitRunner(h)
    approved = nh.inventory(h, runner=runner)
    page.chmod(0o755)
    assert nh.enroll(h, confirmed=True, digest=approved.digest, runner=runner).status == "refused"
    approved = nh.inventory(h, runner=runner)
    (h/"docs").rename(tmp_path/"original-docs")
    (h/"docs").mkdir()
    page.write_text("hello\n")
    page.chmod(0o755)
    assert nh.enroll(h, confirmed=True, digest=approved.digest, runner=runner).status == "refused"
    approved = nh.inventory(h, runner=runner)
    got = nh.enroll(h, confirmed=True, digest=approved.digest, runner=runner)
    assert got.status == "enrolled", got
    assert subprocess.check_output(["git", "-C", str(h), "ls-tree", "HEAD", "docs/page.md"]).startswith(b"100755 blob ")

def test_baseline_many_long_approved_names(tmp_path):
    h = home(tmp_path)
    for i in range(1000):
        (h/"docs"/(f"{i:04d}-" + "a"*120 + ".md")).write_text("page\n")
    runner = nh.GitRunner(h)
    review = nh.inventory(h, runner=runner)
    assert review.state == "not_enrolled" and len(review.tracked) == 1000
    result = nh.enroll(h, confirmed=True, digest=review.digest, runner=runner)
    assert result.status == "enrolled", result
