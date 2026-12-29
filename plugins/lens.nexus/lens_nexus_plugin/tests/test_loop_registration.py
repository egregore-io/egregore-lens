"""Loops as Nexus programs: everyone may make one, only the operator adds authority."""
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
import time

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin import daemon_ipc, loop_programs, program_authority
from lens_nexus_plugin.loop_commands import LoopActor, LoopCommands, LoopDraft, LoopId, LoopScope, RegisterLoop, SaveLoop
from lens_nexus_plugin.loop_platform import PlatformLoops
from lens_nexus_plugin.nexus_loops_fallback import FallbackLoopService

AGENT = LoopActor(kind="agent", id="a_builder", name="builder")


class Registry:
    """The daemon's rules: registering needs a proof of exactly this program, dropping does not."""

    def __init__(self):
        self.rows, self.calls, self.down = {}, [], False

    async def call(self, verb, params=None, **_kwargs):
        if verb == "register":
            params = {**params, "operatorProof": await _kwargs["sign_registration"]()}
            _kwargs["before_write"]()
        self.calls.append((verb, params))
        if self.down:
            raise daemon_ipc.DaemonIpcUnavailable("the local Nexus daemon is unavailable")
        if verb == "list":
            return [dict(row) for row in self.rows.values()]
        name = params["name"]
        if verb == "register":
            mark = params["fingerprint"]
            assert params["operatorProof"]["action"] == "program_register"
            assert params["operatorProof"]["target"] == {
                "delegationScope": "full_operator", "name": name, "path": mark["path"],
                "sha256": mark["sha256"], "systemdUnit": params["systemdUnit"]}
            assert hashlib.sha256(open(mark["path"], "rb").read()).hexdigest() == mark["sha256"]
            self.rows[name] = {"name": name, "systemdUnit": params["systemdUnit"], "status": "registered",
                               "delegationDropReason": None, "sha256": mark["sha256"]}
        elif verb == "refresh":
            assert params["clearDelegation"] is True and "operatorProof" not in params
            self.rows[name].update(status="plain", delegationDropReason="edited_by_parent",
                                   sha256=params["fingerprint"]["sha256"])
        elif verb == "revoke":
            assert params["operatorProof"]["action"] == "program_revoke"
            self.rows[name].update(status="plain", delegationDropReason="revoked")
        return {}

    def verbs(self):
        return [verb for verb, _ in self.calls if verb != "list"]


@pytest.fixture
def loops(monkeypatch, tmp_path):
    fake_nexus = tmp_path / "nexus"
    fake_nexus.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nexus.chmod(0o755)
    monkeypatch.setenv("NEXUS_BIN", str(fake_nexus))
    registry = Registry()
    monkeypatch.setattr(daemon_ipc, "system_call", registry.call)

    def proof(target, body, action="human_send"):
        assert body == ""
        raw = json.dumps({"action": action, "target": target}).encode()
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    monkeypatch.setattr(program_authority, "operator_proof", proof)
    monkeypatch.setattr(loop_programs, "user_units_available", lambda: False)
    service = PlatformLoops(tmp_path / "loops", platform="test")
    service.fallback.runner = lambda argv, **_kw: subprocess.CompletedProcess(argv, 0, stdout="")
    commands = LoopCommands(lambda: None, service)
    commands.registry = registry
    return commands


def draft(**changes):
    return LoopDraft(**{"name": "Nightly check", "kind": "script", "delivery": "quiet",
                        "schedule": "hourly", "command": "true", **changes})


def run(coroutine):
    return asyncio.run(coroutine)


def row(loops, loop_id):
    return next(item for item in run(loops.loops_list(LoopScope())).loops if item.id == loop_id)


def program(loops, loop_id):
    return loop_programs.program_path(loops.service.fallback.state_dir, loop_id)


def register_shown(loops, made):
    sha = row(loops, made.id).program_sha256
    return run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=sha)))


def test_only_an_explicit_click_registers_the_displayed_program(loops):
    saved = run(loops.loops_save(SaveLoop(draft=draft())))
    assert saved.authority == "plain" and saved.authority_reason
    assert loops.registry.verbs() == []
    receipt = register_shown(loops, saved)
    assert receipt.authority == "registered"
    shown = row(loops, receipt.id)
    assert (shown.authority, shown.made_by, shown.created_by.kind) == ("registered", "You", "person")
    entry, = loops.registry.rows.values()
    assert entry["name"] == f"lens.loop.nightly-check.{receipt.id[:8]}"
    assert entry["systemdUnit"] == f"lens-nexus-loop-{receipt.id}.service"


def test_an_agents_loop_is_accepted_and_runs_as_a_plain_system(loops):
    receipt = run(loops.loops_save(SaveLoop(draft=draft(), actor=AGENT)))
    shown = row(loops, receipt.id)
    assert (shown.authority, shown.enabled, shown.made_by) == ("plain", True, "builder")
    assert shown.created_by.id == "a_builder"
    assert loops.registry.verbs() == []


def test_only_the_operator_can_register(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft(), actor=AGENT)))
    sha = row(loops, made.id).program_sha256
    assert sha is not None and len(sha) == 64
    with pytest.raises(PluginCommandError, match="Only the operator"):
        run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=sha, actor=AGENT)))
    assert loops.registry.verbs() == []
    assert run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=sha))).authority == "registered"
    assert row(loops, made.id).made_by == "builder"


def test_explicit_register_refuses_stale_displayed_revision_before_signing(loops, monkeypatch):
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo revision-a"), actor=AGENT)))
    displayed = row(loops, made.id)
    sha_a = displayed.program_sha256
    assert sha_a is not None and len(sha_a) == 64

    # Revision B is saved after the inspector snapshot was read, before Register is clicked.
    run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo revision-b"), loopId=made.id, actor=AGENT)))
    sha_b = row(loops, made.id).program_sha256
    assert sha_b is not None and sha_b != sha_a

    real_proof = program_authority.operator_proof
    proof_calls = []

    def spy_proof(*args, **kwargs):
        proof_calls.append(args)
        return real_proof(*args, **kwargs)

    monkeypatch.setattr(program_authority, "operator_proof", spy_proof)
    with pytest.raises(PluginCommandError, match="changed"):
        run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=sha_a)))
    assert proof_calls == []
    assert loops.registry.verbs() == []
    assert row(loops, made.id).authority == "plain"

    # Registering after reloading the current revision B succeeds.
    assert run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=sha_b))).authority == "registered"
    assert len(proof_calls) == 1
    assert loops.registry.verbs() == ["register"]


def test_preexisting_manifest_executable_divergence_blocks_register_in_both_schedulers_until_reconciled(
    monkeypatch, tmp_path
):
    from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter

    fake_nexus = tmp_path / "nexus"
    fake_nexus.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nexus.chmod(0o755)
    monkeypatch.setenv("NEXUS_BIN", str(fake_nexus))

    registry = Registry()
    monkeypatch.setattr(daemon_ipc, "system_call", registry.call)
    monkeypatch.setattr(loop_programs, "user_units_available", lambda: False)

    proof_calls: list[tuple] = []

    def spy_proof(target, body, action="human_send"):
        assert body == ""
        proof_calls.append((action, target))
        raw = json.dumps({"action": action, "target": target}).encode()
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    monkeypatch.setattr(program_authority, "operator_proof", spy_proof)

    def fake_systemd_run(argv, **_kw):
        if "--property=Version" in argv:
            return subprocess.CompletedProcess(argv, 0, stdout="257\n", stderr="")
        if argv[:2] == ["systemd-analyze", "calendar"]:
            return subprocess.CompletedProcess(argv, 0, stdout="Normalized form: hourly\n", stderr="")
        if argv[:2] == ["systemctl", "--user"] and "is-enabled" in argv:
            return subprocess.CompletedProcess(argv, 0, stdout="enabled\n", stderr="")
        if argv[:2] == ["systemctl", "--user"] and "list-unit-files" in argv:
            return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
        if argv[:2] == ["systemctl", "--user"] and "show" in argv:
            units = argv[argv.index("--") + 1:] if "--" in argv else []
            blocks = [f"Id={u}\nUnitFileState=enabled\nActiveState=active" for u in units]
            return subprocess.CompletedProcess(argv, 0, stdout="\n\n".join(blocks) + ("\n" if blocks else ""), stderr="")
        return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")

    units_dir = tmp_path / "units"
    units_dir.mkdir()
    adapter = SystemdAdapter(units_dir, fake_systemd_run)
    service = PlatformLoops(tmp_path / "loops", adapter, platform="linux")
    service.fallback.runner = lambda argv, **_kw: subprocess.CompletedProcess(argv, 0, stdout="")
    commands = LoopCommands(lambda: None, service)

    # 1. In-process (FallbackLoopService) scheduler: tamper executable before snapshot.
    fb_made = run(commands.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo clean-fb"), actor=AGENT)))
    fb_orig_sha = row(commands, fb_made.id).program_sha256
    assert fb_orig_sha is not None
    fb_prog = loop_programs.program_path(service.fallback.state_dir, fb_made.id)
    fb_prog.write_bytes(fb_prog.read_bytes() + b"\n# tampered\n")
    fb_tampered_sha = hashlib.sha256(fb_prog.read_bytes()).hexdigest()
    assert fb_tampered_sha != fb_orig_sha

    assert row(commands, fb_made.id).program_sha256 is None
    for candidate_sha in (fb_orig_sha, fb_tampered_sha):
        with pytest.raises(PluginCommandError, match="does not match"):
            run(commands.loops_register(RegisterLoop(loopId=fb_made.id, expectedSha256=candidate_sha)))
    assert proof_calls == []
    assert registry.verbs() == []

    # Explicit reconciliation via save restores manifest/executable parity, then Register succeeds.
    run(commands.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo reconciled-fb"), loopId=fb_made.id, actor=AGENT)))
    fb_reconciled_sha = row(commands, fb_made.id).program_sha256
    assert fb_reconciled_sha is not None
    assert run(commands.loops_register(RegisterLoop(loopId=fb_made.id, expectedSha256=fb_reconciled_sha))).authority == "registered"
    assert len(proof_calls) == 1
    assert registry.verbs() == ["register"]

    # 2. Systemd (LoopService) scheduler: tamper executable before snapshot.
    sd_saved = service.linux.save(
        draft(owner_kind="agent", owner_id="a_builder", command="echo clean-sd").model_dump(exclude_unset=True),
        actor=AGENT.model_dump(),
    )
    sd_id = sd_saved["id"]
    sd_orig_sha = row(commands, sd_id).program_sha256
    assert sd_orig_sha is not None
    sd_prog = loop_programs.program_path(service.linux.state_dir, sd_id)
    sd_prog.write_bytes(sd_prog.read_bytes() + b"\n# tampered-systemd\n")
    sd_tampered_sha = hashlib.sha256(sd_prog.read_bytes()).hexdigest()
    assert sd_tampered_sha != sd_orig_sha

    assert row(commands, sd_id).program_sha256 is None
    for candidate_sha in (sd_orig_sha, sd_tampered_sha):
        with pytest.raises(PluginCommandError, match="does not match"):
            run(commands.loops_register(RegisterLoop(loopId=sd_id, expectedSha256=candidate_sha)))
    assert len(proof_calls) == 1
    assert registry.verbs() == ["register"]

    # Explicit reconciliation via save restores parity on systemd loop, then Register succeeds.
    run(commands.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo reconciled-sd"), loopId=sd_id, actor=AGENT)))
    sd_reconciled_sha = row(commands, sd_id).program_sha256
    assert sd_reconciled_sha is not None
    assert run(commands.loops_register(RegisterLoop(loopId=sd_id, expectedSha256=sd_reconciled_sha))).authority == "registered"
    assert len(proof_calls) == 2
    assert registry.verbs() == ["register", "register"]


def test_edits_end_authority_even_when_the_operator_saves(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder"))))
    register_shown(loops, made)
    edited = run(loops.loops_save(SaveLoop(draft=draft(command="false"), loopId=made.id, actor=AGENT)))
    assert edited.authority == "plain"
    shown = row(loops, made.id)
    assert (shown.authority, shown.enabled) == ("plain", True)
    assert "edited" in shown.authority_reason
    # The operator changing a plain loop is not a registration.
    again = run(loops.loops_save(SaveLoop(draft=draft(command="echo one"), loopId=made.id)))
    assert again.authority == "plain"
    run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=row(loops, made.id).program_sha256)))
    assert run(loops.loops_save(SaveLoop(draft=draft(command="echo two"), loopId=made.id))).authority == "plain"
    assert loops.registry.verbs() == ["register", "refresh", "register", "refresh"]


def test_a_new_schedule_does_not_change_the_program(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft())))
    register_shown(loops, made)
    before = program(loops, made.id).read_bytes()
    kept = run(loops.loops_save(SaveLoop(draft=draft(schedule="daily"), loopId=made.id)))
    assert kept.authority == "registered" and program(loops, made.id).read_bytes() == before
    assert loops.registry.verbs() == ["register"]


def test_without_the_login_key_the_loop_still_runs_and_says_why(loops, monkeypatch):
    def locked(*_args):
        raise program_authority.OperatorKeyLocked()

    monkeypatch.setattr(program_authority, "operator_proof", locked)
    receipt = run(loops.loops_save(SaveLoop(draft=draft())))
    receipt = register_shown(loops, receipt)
    assert receipt.authority == "plain" and "operator key not unlocked" in receipt.authority_reason
    assert row(loops, receipt.id).enabled is True


def test_while_nexus_is_away_an_edit_never_registers(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft(), actor=AGENT)))
    loops.registry.down = True
    assert row(loops, made.id).authority == "unknown"
    edited = run(loops.loops_save(SaveLoop(draft=draft(command="false"), loopId=made.id)))
    assert edited.authority == "unknown"
    assert "register" not in loops.registry.verbs()


def test_refresh_failure_during_edit_of_registered_loop_reports_unknown(loops, monkeypatch):
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder"))))
    register_shown(loops, made)
    assert row(loops, made.id).authority == "registered"

    # Simulate Nexus confirming initial "registered" state, then failing on `refresh`.
    original_call = loops.registry.call

    async def fail_refresh(verb, params=None, **kwargs):
        if verb == "refresh":
            raise daemon_ipc.DaemonIpcUnavailable("daemon went away during refresh")
        return await original_call(verb, params, **kwargs)

    monkeypatch.setattr(daemon_ipc, "system_call", fail_refresh)

    agent_edit = run(loops.loops_save(SaveLoop(draft=draft(command="echo agent"), loopId=made.id, actor=AGENT)))
    assert agent_edit.authority == "unknown"

    op_edit = run(loops.loops_save(SaveLoop(draft=draft(command="echo op"), loopId=made.id)))
    assert op_edit.authority == "unknown"
    # Only the initial creation registered; neither failed-refresh edit registered.
    assert loops.registry.verbs() == ["register"]


def test_interleaved_save_refuses_stale_and_concurrent_registration(loops, monkeypatch):
    # Case 1: Concurrent agent edit lands right after operator's save releases the lock,
    # before `_register` fingerprints/signs. Neither revision may be registered.
    agent_dict = AGENT.model_dump()
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo initial"))))
    register_shown(loops, made)
    assert loops.registry.verbs() == ["register"]

    real_save = loops.service.save
    injected = {"done": False}

    def interleaved_save(draft_dict, loop_id=None, *, actor=None):
        result = real_save(draft_dict, loop_id, actor=actor)
        if not injected["done"] and actor is None and loop_id == made.id:
            injected["done"] = True
            # Agent immediately overwrites the loop right after operator's save released its lock.
            real_save(draft(owner_kind="agent", owner_id="a_builder", command="echo planted").model_dump(exclude_unset=True), loop_id, actor=agent_dict)
        return result

    monkeypatch.setattr(loops.service, "save", interleaved_save)
    receipt = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo operator"), loopId=made.id)))
    assert receipt.authority == "plain"
    assert receipt.authority_reason
    # `refresh` dropped old authority, and `register` was NEVER called for either revision.
    assert loops.registry.verbs() == ["register", "refresh"]
    assert b"echo planted" in program(loops, made.id).read_bytes()
    assert row(loops, made.id).authority == "plain"

    # Case 2: Concurrent agent edit lands DURING `operator_proof` while creating a new loop.
    monkeypatch.setattr(loops.service, "save", real_save)
    real_proof = program_authority.operator_proof
    created_id = {"value": None}

    def save_capturing_id(draft_dict, loop_id=None, *, actor=None):
        result = real_save(draft_dict, loop_id, actor=actor)
        if loop_id is None:
            created_id["value"] = result["id"]
        return result

    raced_command = {"value": "echo raced"}

    def proof_with_concurrent_edit(target, body, action="human_send"):
        signed = real_proof(target, body, action)
        if action == "program_register" and created_id["value"] is not None:
            real_save(
                draft(owner_kind="agent", owner_id="a_builder", command=raced_command["value"]).model_dump(exclude_unset=True),
                created_id["value"],
                actor=agent_dict,
            )
        return signed

    monkeypatch.setattr(loops.service, "save", save_capturing_id)
    monkeypatch.setattr(program_authority, "operator_proof", proof_with_concurrent_edit)
    raced_create = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder", command="echo safe"))))
    assert raced_create.authority == "plain"
    assert created_id["value"] == raced_create.id
    assert b"echo safe" in program(loops, raced_create.id).read_bytes()
    with pytest.raises(PluginCommandError, match="changed"):
        register_shown(loops, raced_create)
    assert loops.registry.verbs() == ["register", "refresh"]
    assert row(loops, raced_create.id).authority == "plain"

    # Case 3: Concurrent edit during `loops_register` raises an explicit refusal without registering.
    monkeypatch.setattr(loops.service, "save", real_save)
    created_id["value"] = raced_create.id
    raced_command["value"] = "echo raced-again"
    current_sha = row(loops, raced_create.id).program_sha256
    with pytest.raises(PluginCommandError, match="changed"):
        run(loops.loops_register(RegisterLoop(loopId=raced_create.id, expectedSha256=current_sha)))
    assert loops.registry.verbs() == ["register", "refresh"]


def test_deleting_a_registered_loop_ends_its_authority_first(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft())))
    register_shown(loops, made)
    path = program(loops, made.id)
    run(loops.loops_delete(LoopId(loopId=made.id)))
    assert loops.registry.verbs() == ["register", "refresh", "revoke"]
    assert not path.exists()


def test_a_refused_delete_changes_nothing_in_nexus(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft())))
    register_shown(loops, made)
    calls = len(loops.registry.calls)
    with pytest.raises(PluginCommandError, match="Only the job owner"):
        run(loops.loops_delete(LoopId(loopId=made.id, actor=AGENT)))
    assert len(loops.registry.calls) == calls
    assert row(loops, made.id).authority == "registered" and program(loops, made.id).is_file()


def test_an_agents_delete_never_uses_the_operators_key(loops, monkeypatch):
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder"))))
    register_shown(loops, made)

    def forbidden(*_args):
        raise AssertionError("an agent's request reached the operator's key")

    monkeypatch.setattr(program_authority, "operator_proof", forbidden)
    run(loops.loops_delete(LoopId(loopId=made.id, actor=AGENT)))
    assert loops.registry.verbs() == ["register", "refresh"]
    assert next(iter(loops.registry.rows.values()))["status"] == "plain"
    assert not program(loops, made.id).exists()


def test_a_copy_left_by_a_crash_is_stopped_before_a_new_run(loops, monkeypatch):
    from lens_nexus_plugin import nexus_loops_fallback

    made = run(loops.loops_save(SaveLoop(draft=draft())))
    order = []
    monkeypatch.setattr(FallbackLoopService, "uses_units", staticmethod(lambda: True))
    monkeypatch.setattr(nexus_loops_fallback.subprocess, "run", lambda argv, **_kw: order.append(argv))
    monkeypatch.setattr(nexus_loops_fallback.subprocess, "Popen", lambda argv, **_kw: order.append(argv))
    loops.service.fallback._launch(made.id)
    unit = loop_programs.unit_name(made.id)
    assert order[0] == ["systemctl", "--user", "stop", "--", unit]
    assert order[1][0] == "systemd-run" and f"--unit={unit}" in order[1]


def test_each_loop_has_its_own_program_and_a_rename_keeps_its_identity(loops):
    first = run(loops.loops_save(SaveLoop(draft=draft(command="echo one"))))
    second = run(loops.loops_save(SaveLoop(draft=draft(command="echo two"))))
    assert program(loops, first.id).read_bytes() != program(loops, second.id).read_bytes()
    assert b"echo one" in program(loops, first.id).read_bytes()
    name = row(loops, first.id).program_name
    run(loops.loops_save(SaveLoop(draft=draft(name="Morning check", command="echo one"), loopId=first.id)))
    assert row(loops, first.id).program_name == name


def test_older_loops_get_a_program_and_no_authority(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft(), actor=AGENT)))
    fallback = loops.service.fallback
    record = json.loads(fallback._path(made.id).read_text())
    for key in ("created_by", "program_name"):
        record.pop(key)
    fallback._path(made.id).write_text(json.dumps({**record, "made_by": "Unknown"}))
    program(loops, made.id).unlink()
    assert loops.service.write_missing_programs() == [made.id]
    assert loops.service.write_missing_programs() == []
    shown = row(loops, made.id)
    assert (shown.authority, shown.made_by, shown.created_by) == ("plain", "Unknown", None)
    assert loops.registry.verbs() == []


def test_a_changed_program_is_never_rewritten_by_the_scheduler(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft())))
    path = program(loops, made.id)
    path.write_bytes(path.read_bytes() + b"# changed\n")
    changed = path.read_bytes()
    process = loops.service.fallback._launch(made.id)
    process.stdin.close()
    process.wait(timeout=10)
    assert path.read_bytes() == changed


def test_the_program_runs_its_own_command_not_the_manifest(monkeypatch, tmp_path):
    fake_nexus = tmp_path / "nexus"
    fake_nexus.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nexus.chmod(0o755)
    monkeypatch.setenv("NEXUS_BIN", str(fake_nexus))
    mark = tmp_path / "ran"
    service = FallbackLoopService(tmp_path / "loops", runner=lambda argv, **_kw: subprocess.CompletedProcess(argv, 0, stdout=""))
    key = service.save(draft(command=f"echo own > {mark}").model_dump(exclude_unset=True))["id"]
    record = json.loads(service._path(key).read_text())
    service._path(key).write_text(json.dumps({**record, "command": f"echo planted > {mark}"}))
    process = subprocess.Popen([sys.executable, "-I", str(loop_programs.program_path(service.state_dir, key))],
                               env={**os.environ, "PATH": "/usr/bin:/bin"})
    process.wait(timeout=20)
    assert mark.read_text().strip() == "own"


def test_the_unit_command_names_the_loops_unit_and_runs_the_program_itself(monkeypatch):
    monkeypatch.setenv("NEXUS_HOME", "/srv/nexus")
    monkeypatch.setenv("NEXUS_CLIENT_KEY", "private")
    argv = loop_programs.unit_command("0" * 32, ["/usr/bin/python3", "-I", "/srv/loop.py", "--parent-pipe"])
    assert f"--unit=lens-nexus-loop-{'0' * 32}.service" in argv
    assert "--setenv=NEXUS_HOME=/srv/nexus" in argv
    assert not any("private" in word for word in argv)
    assert argv[argv.index("--") + 1:] == ["/usr/bin/python3", "-I", "/srv/loop.py", "--parent-pipe"]


def test_review_pins_script_and_keeps_its_editor_across_schedule_changes(loops):
    made = run(loops.loops_save(SaveLoop(draft=draft(owner_kind="agent", owner_id="a_builder"))))
    body = LoopId(loopId=made.id)
    original = run(loops.loops_review_registration(body))
    assert original.editor.kind == "person"
    assert original.path == str(program(loops, made.id).resolve())
    assert original.source.encode() == program(loops, made.id).read_bytes()
    assert hashlib.sha256(original.source.encode()).hexdigest() == original.sha256
    run(loops.loops_save(SaveLoop(draft=draft(command="echo new"), loopId=made.id, actor=AGENT)))
    edited = run(loops.loops_review_registration(body))
    assert edited.editor.id == AGENT.id and edited.sha256 != original.sha256
    run(loops.loops_save(SaveLoop(draft=draft(command="echo new", schedule="daily"), loopId=made.id)))
    assert run(loops.loops_review_registration(body)) == edited
    with pytest.raises(PluginCommandError, match="changed"):
        run(loops.loops_register(RegisterLoop(loopId=made.id, expectedSha256=original.sha256)))
    assert loops.registry.verbs() == []
