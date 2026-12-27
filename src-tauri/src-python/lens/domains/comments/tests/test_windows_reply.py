"""Unix-only local replies fail before touching keys or sockets."""

import asyncio
import os
import sys

import pytest

from lens import cli
from lens.domains.comments import authority, capabilities, lens_reply, lens_thread, reply_ingress


def test_without_unix_identity_no_local_reply_is_trusted(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(authority, "_data_home", lambda: tmp_path)
    monkeypatch.setenv("USERNAME", "example")
    for name in ("geteuid", "fchmod", "O_NOFOLLOW", "O_DIRECTORY"):
        monkeypatch.delattr(os, name, raising=False)
    monkeypatch.setitem(sys.modules, "fcntl", None)

    # Ordinary profile reads still work. A profile name gives no peer authority.
    binding = authority.profile_binding()
    peer = authority.ReplyPeer(0, 1, "unix_socket", "store", binding, authority._HOST)
    assert authority.peer_problem(peer) == "peer"
    actor = authority.AdmissionAuthority("host_local_user", 0, "store", binding, None, authority._HOST)
    with pytest.raises(RuntimeError, match="verified Unix user"):
        authority.check_authority(None, actor)
    assert capabilities.credentials_dir_fd(create=False) is None
    with pytest.raises(RuntimeError, match="private Unix files"):
        capabilities.credentials_dir_fd(create=True)
    status = asyncio.run(reply_ingress.ReplyIngress(None).start())
    assert status.state == "unavailable"
    assert "Linux peer credentials" in status.reason

    with pytest.raises(cli.CliError, match="does not work on Windows yet"):
        cli.UnixSocketBoardClient(tmp_path)._call("comments.threads_list", {})
    with pytest.raises(SystemExit) as refusal:
        lens_reply.main(["--home", str(tmp_path), "a" * 32])
    assert refusal.value.code == 2
    assert lens_thread.main(["--home", str(tmp_path), "reply", "TH-1"]) == 1
    assert capsys.readouterr().err.count("Linux peer credentials") == 2
    assert not (tmp_path / "comment-reply").exists()
