import errno
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests.test_nerve_history_capture import enrolled_home, host_save, PAGE, save_lines, fx

def test_a_queue_sync_error_cannot_deny_a_runnable_entry(tmp_path, monkeypatch):
    h, r = enrolled_home(tmp_path)
    sync = os.fsync
    def fail(fd):
        if os.readlink(f"/proc/self/fd/{fd}").endswith("/lens/queue"):
            raise OSError(errno.EIO, "queue directory sync")
        return sync(fd)
    with monkeypatch.context() as m:
        m.setattr(os, "fsync", fail)
        first = host_save(h, PAGE, "published", "act", r)
    later = nh.capture_pending(h, runner=r)
    assert not (first.state == "not_queued" and any(o.state == "recorded" for o in later)), (first,later)

def test_short_ledger_write_cannot_lose_the_only_receipt(tmp_path, monkeypatch):
    h,r = enrolled_home(tmp_path)
    write = os.write
    def short(fd, data):
        if os.readlink(f"/proc/self/fd/{fd}").endswith("/lens/ledger.jsonl") and len(data)>32:
            return write(fd, data[:31])
        return write(fd,data)
    monkeypatch.setattr(os, "write",short)
    result = host_save(h,PAGE,"published","act",r)
    ledger=(h/".git/lens/ledger.jsonl").read_bytes()
    assert result.state != "recorded" or (b'"action_id":"act"' in ledger and ledger.endswith(b"\n")), result

def test_two_callers_cannot_reserve_one_action_for_two_pages(tmp_path, monkeypatch):
    h,r = enrolled_home(tmp_path)
    start=Barrier(2)
    enqueue=nh._enqueue
    def together(*args, **kw):
        start.wait(timeout=3)
        return enqueue(*args, **kw)
    monkeypatch.setattr(nh, "_enqueue", together)
    with ThreadPoolExecutor(2) as pool:
        futures=[pool.submit(host_save,h,p,"written "+p,"same-action",r) for p in (PAGE,"docs/b.md")]
        outcomes=[f.result() for f in futures]
    nh.capture_pending(h,runner=r)
    claims=[line["path"] for line in save_lines(h) if line["action_id"]=="same-action"]
    assert len(claims)<=1,(outcomes,claims)

def test_failed_receipt_sync_is_not_proof_on_retry(tmp_path,monkeypatch):
    h,r=enrolled_home(tmp_path)
    sync=os.fsync
    def fail(fd):
        if os.readlink(f"/proc/self/fd/{fd}").endswith("/lens/ledger.jsonl"):
            raise OSError(errno.EIO,"receipt sync")
        return sync(fd)
    monkeypatch.setattr(os,"fsync",fail)
    first=host_save(h,PAGE,"one","a",r)
    retry=nh.capture_pending(h,runner=r)
    assert first.state=="partial" and [o.state for o in retry]==["partial"],(first,retry)

def test_queue_limit_at_256(tmp_path):
    import json
    h,r=enrolled_home(tmp_path)
    base=nh.save_base(h,PAGE,runner=r)
    offline=nh.GitRunner(h,path_env="")
    first=host_save(h,PAGE,"x","a1",offline,base=base)
    assert first.state=="pending"
    queue=h/".git/lens/queue"
    raw=(queue/"00000001.entry").read_bytes()
    head,body=raw.split(b"\n",1)
    for i in range(2,257):
        row={**json.loads(head),"seq":i,"action_id":f"a{i}"}
        (queue/f"{i:08d}.entry").write_bytes(json.dumps(row).encode()+b"\n"+body)
    extra=host_save(h,PAGE,"x","extra",offline,base=base)
    assert (extra.state,len(list(queue.glob("*.entry"))))==("not_queued",256)
