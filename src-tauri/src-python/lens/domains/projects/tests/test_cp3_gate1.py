import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

spec = importlib.util.spec_from_file_location("cp3nh", Path(__file__).resolve().parents[6]/"src-tauri/src-python/lens/domains/projects/nerve_history.py")
nh = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = nh
spec.loader.exec_module(nh)

A, B = "docs/a.md", "docs/b.md"
def git(home, *args):
    return subprocess.check_output(["git", "-C", str(home), "-c", "user.name=Demo", "-c", "user.email=demo@example.org", *args]).decode().strip()
def enrolled(t):
    h = t/"h"
    (h/"docs").mkdir(parents=True)
    for p in (A,B):
        (h/p).write_text("first\n")
    runner = nh.GitRunner(h)
    assert nh.enroll(h, confirmed=True, digest=nh.inventory(h,runner=runner).digest,runner=runner).status == "enrolled"
    return h, runner
def capture(h,r,path,base,action):
    data = f"{action}\n".encode()
    (h/path).write_bytes(data)
    return nh.capture_save(h,path,data,action_id=action,saved_at_ms=1795555000000,writer=nh.Writer("local_user"),base=base,runner=r)

def test_base_from_before_restoring_same_repository_copy(tmp_path):
    h,r = enrolled(tmp_path)
    base = nh.save_base(h,A,runner=r)
    (h/".git").rename(tmp_path/"original")
    shutil.copytree(tmp_path/"original",h/".git")
    new = nh.save_base(h,A,runner=r)
    assert (tmp_path/"original").stat().st_ino != (h/".git").stat().st_ino
    got = capture(h,r,A,base,"act-a")
    assert got.state == "pending", (got,base.repository,new.repository)

def test_fallback_entry_is_entry_at_base_tip(tmp_path):
    h,r = enrolled(tmp_path)
    (h/A).write_text("committed externally\n")
    git(h,"add",A)
    git(h,"commit","-m","outside commit")
    got = capture(h,r,B,nh.save_base(h,B,runner=r),"act-b")
    assert got.state == "recorded", got
    base = nh.save_base(h,A,runner=nh.GitRunner(h,path_env=""))
    assert base.source == "ledger" and base.tip
    actual = git(h,"rev-parse",base.tip+":"+A)
    assert base.entry == ("100644",actual), (base.tip,base.entry,actual)

def test_duplicate_action_different_pages_arriving_concurrently(tmp_path,monkeypatch):
    h,r = enrolled(tmp_path)
    bases = {p:nh.save_base(h,p,runner=r) for p in (A,B)}
    both_ready = threading.Barrier(2)
    original = nh._enqueue
    def together(*args, **kwargs):
        both_ready.wait(timeout=2)
        return original(*args, **kwargs)
    monkeypatch.setattr(nh,"_enqueue",together)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda p:capture(h,r,p,bases[p],"one-action"), (A,B)))
    pending = nh.capture_pending(h, runner=r)
    assert any(res.state == "not_queued" for res in results), (results,pending,git(h,"rev-list","--count","main"))
