import time
from types import SimpleNamespace
from unittest.mock import Mock
import pytest
from lens import program_identity as api
from lens import trace_context as logs

ORIGIN = "http://127.0.0.1:4100"


@pytest.fixture
def program(tmp_path, monkeypatch):
    import json

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"daemonBootId": "boot"})
    )
    shared = dict(
        name="lens",
        agent_id="a_lens",
        session_id="s_lens",
        daemon_boot_id="boot",
        delegation_scope="full_operator",
        kind="system",
        tier="system",
    )
    token = SimpleNamespace(
        **shared,
        origin=ORIGIN,
        expires_at=int(time.time() * 1000) + 60000,
        token="nx_sys_test",
    )
    caller = dict(
        name="lens",
        project="default",
        sessionId="s_lens",
        runtimeId="s_lens",
        agentId="a_lens",
        kind="system",
        tier="system",
        locality="local",
        clientKey="key",
    )
    prog = SimpleNamespace(
        **shared,
        content_changed=False,
        operator_session_unlocked=True,
        operator_login_epoch="login",
        mint_id="mint",
        daemon_ipc_caller=Mock(return_value=caller),
        gateway_token_sync=Mock(return_value=token),
    )
    monkeypatch.setattr(api, "_connect", Mock(return_value=prog))
    return prog


def test_verified_identity_and_denial_rotation(program):
    assert api.program_info().agent_id == "a_lens"
    assert api.ipc_auth()["clientKey"] == "key"
    assert (
        api.gateway_token(ORIGIN, force_refresh=True, denied_token="old")
        == "nx_sys_test"
    )
    assert not program.gateway_token_sync.call_args.kwargs["force_refresh"]
    api.gateway_token(ORIGIN, force_refresh=True, denied_token="nx_sys_test")
    assert program.gateway_token_sync.call_args.kwargs["force_refresh"]


@pytest.mark.parametrize(
    "field,value",
    [
        ("origin", "http://other"),
        ("expires_at", 0),
        ("name", "other"),
        ("agent_id", "a_other"),
        ("session_id", "other"),
        ("delegation_scope", None),
        ("token", "nx_op_bad"),
        ("daemon_boot_id", "wrong"),
        ("tier", "admin"),
        ("kind", "human"),
    ],
)
def test_wrong_gateway_binding_refused(program, field, value):
    setattr(program.gateway_token_sync.return_value, field, value)
    with pytest.raises(api.ProgramIdentityError):
        api.gateway_token(ORIGIN)


def test_integrity_change_reports_attention(program, monkeypatch):
    report = Mock()
    monkeypatch.setattr(api, "_integrity_notice", report)
    program.content_changed = True
    with pytest.raises(api.ProgramIdentityError, match="delegation_missing"):
        api.ipc_auth()
    report.assert_called_once()


def test_unverified_identity_never_posts(program, monkeypatch, tmp_path):
    program.delegation_scope = None
    post = Mock()
    monkeypatch.setattr(logs, "_post_batch_once", post)
    logs._deliver_records_to_nexus(tmp_path, [{"event": "queued"}], gateway_url=ORIGIN)
    post.assert_not_called()
    assert "queued" in (tmp_path / "logs/spool-lens.jsonl").read_text()


def test_child_and_boot_cannot_cross(program):
    with pytest.raises(api.ProgramIdentityError):
        api.gateway_token(ORIGIN, child="lens.action-board")
    program.daemon_boot_id = "old"
    with pytest.raises(api.ProgramIdentityError, match="wrong_boot"):
        api.ipc_auth()


def test_program_tokens_redacted():
    for role in ("program", "carrier"):
        assert "nx_sys_secret" not in logs.scrub_secrets(
            f"x-nexus-{role}-token: nx_sys_secret"
        )
    bare = "Bearer dropped; token nx_sys_eyJ2IjoxfQ.sig_part- failed."
    scrubbed = logs.scrub_secrets(bare)
    assert "nx_sys_" not in scrubbed
    assert "eyJ2IjoxfQ" not in scrubbed
    assert "sig_part" not in scrubbed
    assert scrubbed.endswith(" [REDACTED] failed.")


def test_gateway_exchange_content_changed_reports_attention(program, monkeypatch):
    report = Mock()
    monkeypatch.setattr(api, "_integrity_notice", report)
    program.gateway_token_sync.return_value.content_changed = True
    with pytest.raises(api.ProgramIdentityError, match="delegation_missing"):
        api.gateway_token(ORIGIN)
    report.assert_called_once_with("lens")


def test_integrity_card_roundtrip():
    from lens.domains.projects.needs_you import needs_you_list_sync
    from lens.schemas import NeedsYouListArgs

    api._integrity_notice("lens")
    api._integrity_notice("lens")
    cards = needs_you_list_sync(NeedsYouListArgs()).items
    matches = [c for c in cards if c.dedupe_key == "program_integrity_changed:lens"]
    assert len(matches) == 1
    assert matches[0].metadata["kind"] == "program_integrity_changed"


def test_sdk_error_is_sanitized_and_classified(program):
    for reason in ("revoked", "not_registered", "wrong_boot", "unavailable"):
        error = RuntimeError("never print credentials")
        error.code = reason.upper()
        api._connect.side_effect = error
        with pytest.raises(api.ProgramIdentityError) as caught:
            api.ipc_auth()
        assert caught.value.reason == reason
        assert "credentials" not in str(caught.value)


def test_invalid_caller_and_untrusted_origin(program):
    program.daemon_ipc_caller.return_value["kind"] = "human"
    with pytest.raises(api.ProgramIdentityError):
        api.ipc_auth()
    for bad in (
        "file:///tmp",
        "http://host/path",
        "http://user@host",
        "http://host/?q",
    ):
        with pytest.raises(api.ProgramIdentityError):
            api.gateway_token(bad)
    program.gateway_token_sync.assert_not_called()


def test_simultaneous_denials_rotate_only_once(program):
    from concurrent.futures import ThreadPoolExecutor
    from copy import copy

    cached = copy(program.gateway_token_sync.return_value)

    def exchange(*, origin, force_refresh):
        if force_refresh:
            cached.token = "nx_sys_new"
        return cached

    program.gateway_token_sync.side_effect = exchange
    with ThreadPoolExecutor(max_workers=4) as workers:
        calls = [
            workers.submit(
                api.gateway_token,
                ORIGIN,
                force_refresh=True,
                denied_token="nx_sys_test",
            )
            for _ in range(8)
        ]
        assert all(call.result() == "nx_sys_new" for call in calls)
    assert (
        sum(
            call.kwargs["force_refresh"]
            for call in program.gateway_token_sync.call_args_list
        )
        == 1
    )


def test_boot_change_during_exchange_rejects_token(program, tmp_path):
    def rotate(**kwargs):
        (tmp_path / "daemon-ipc-endpoint.json").write_text('{"daemonBootId":"new"}')
        return program.gateway_token_sync.return_value

    program.gateway_token_sync.side_effect = rotate
    with pytest.raises(api.ProgramIdentityError, match="wrong_boot"):
        api.gateway_token(ORIGIN)


def test_prelogin_uses_plain_system_identity(program):
    program.operator_session_unlocked = False
    program.operator_login_epoch = None
    program.delegation_scope = None
    program.gateway_token_sync.return_value.delegation_scope = None
    info = api.program_info()
    assert not info.operator_session_unlocked and info.operator_login_epoch is None
    assert info.delegation_scope is None
    assert api.ipc_auth()["tier"] == "system"
    assert api.gateway_token(ORIGIN) == "nx_sys_test"
    program.gateway_token_sync.return_value.delegation_scope = "full_operator"
    with pytest.raises(api.ProgramIdentityError):
        api.gateway_token(ORIGIN)


def test_session_lock_is_distinct_from_missing_registration(program):
    error = RuntimeError()
    error.code = "operator_session_locked"
    api._connect.side_effect = error
    with pytest.raises(api.ProgramIdentityError, match="operator_session_locked"):
        api.program_info()


def test_who_lens_is_now_is_never_answered_from_memory(program):
    """A desktop sign-in, sign-out or new key changes the answer without a daemon restart."""

    def asked_afresh():
        return api._connect.call_args.kwargs["force_refresh"]

    api.program_info()
    assert asked_afresh() is True
    api.ipc_auth()
    assert asked_afresh() is True
    api.gateway_token(ORIGIN)
    assert asked_afresh() is False
    api.gateway_token(ORIGIN, force_refresh=True, denied_token="nx_sys_test")
    assert asked_afresh() is True


def test_trace_refusal_is_logged_once_and_records_stay_queued(tmp_path, monkeypatch, caplog):
    import threading

    queued = []
    monkeypatch.setattr(logs, "_TRACE_IDENTITY_WARNING", threading.Event())
    monkeypatch.setattr(logs, "_append_records_to_spool", lambda home, records: queued.extend(records))
    monkeypatch.setattr(logs, "gateway_token", Mock(side_effect=api.ProgramIdentityError("sdk_missing")))
    with caplog.at_level("WARNING", logger=logs.__name__):
        for n in range(2):
            logs._deliver_records_to_nexus(tmp_path, [{"n": n}], gateway_url=ORIGIN)
    assert queued == [{"n": 0}, {"n": 1}]
    assert len([r for r in caplog.records if r.name == logs.__name__]) == 1


def test_no_new_direct_program_identity_clients():
    """Keep SDK and token acquisition inside the reviewed identity boundaries."""
    import ast
    from pathlib import Path

    host = Path(api.__file__).resolve().parent
    plugins = host.parents[2] / "plugins"
    allowed = {
        host / "program_identity.py": {"connect_program_sync", "gateway_token_sync"},
        host / "trace_context.py": {"gateway_token"},
        host / "bus/nexus_transport.py": {"gateway_token", "ipc_auth"},
        plugins / "lens.nexus/lens_nexus_plugin/program_authority.py": {
            "program_token", "gateway_token", "ipc_auth", "program_info", "probe_program_info",
        },
        plugins / "lens.nexus/lens_nexus_plugin/backend.py": {"program_token"},
        plugins / "lens.nexus/lens_nexus_plugin/recording_auth.py": {"program_token"},
    }
    guarded = {"connect_program"}.union(*allowed.values())
    violations = []
    for root in (host, plugins):
        for path in root.rglob("*.py"):
            if "tests" in path.parts or path.name.startswith("test_"):
                continue
            source = path.read_text(encoding="utf-8")
            if not any(name in source for name in guarded):
                continue
            tree = ast.parse(source)
            aliases = {n.asname: n.name for n in ast.walk(tree) if isinstance(n, ast.alias) and n.asname}
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                name = getattr(node.func, "attr", getattr(node.func, "id", None))
                name = aliases.get(name, name)
                if name in guarded and name not in allowed.get(path, ()):
                    violations.append((str(path), node.lineno, name))
    assert not violations


@pytest.mark.parametrize("layout", ["regular", "namespace", "absent"])
def test_private_sdk_import_with_different_framework_layouts(tmp_path, layout):
    import shutil
    import subprocess
    import sys

    host = tmp_path / "src-tauri" / "src-python" / "lens"
    host.mkdir(parents=True)
    shutil.copyfile(api.__file__, host / "program_identity.py")
    sdk = tmp_path / ".lens-sdk" / "egregore" / "nexus"
    sdk.mkdir(parents=True)
    (sdk / "__init__.py").touch()
    (sdk / "program.py").write_text("def connect_program_sync(): return 'snapshot'")
    if layout != "absent":
        package = tmp_path / "installed" / "egregore"
        package.mkdir(parents=True)
        (package / "other.py").touch()
        if layout == "regular":
            (package / "__init__.py").touch()
    subprocess.run(
        [sys.executable, "-I", "-S", "-c", """
import sys
sys.path[:0] = ["src-tauri/src-python", "installed"]
before = sys.path.copy()
from lens import program_identity
assert program_identity._connect() == "snapshot"
assert sys.path == before
if sys.argv[1] != "absent":
    import egregore.other
""", layout],
        cwd=tmp_path, check=True,
    )
