"""The Lens commands skill (plugins/lens.nexus/skills/lens-commands): its one
script prints Lens command envelopes with the lens_ask_user rules, and hands
comment-thread commands to lens_thread.py unchanged."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from lens.mcp import ask_user

ROOT = Path(__file__).resolve().parents[5]
SKILL = ROOT / "plugins" / "lens.nexus" / "skills" / "lens-commands"
SCRIPT = SKILL / "lens_command.py"
CASES = json.loads((ROOT / "src/testing/fixtures/askUser/ask-user-cases.json").read_text(encoding="utf-8"))
FIXTURE = json.loads((ROOT / "src/testing/fixtures/askUser/ask-user-envelope.json").read_text(encoding="utf-8"))


def run(*args: str, stdin: str | None = None, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        input=stdin, capture_output=True, text=True, timeout=30,
        env={**os.environ, **(env or {})},
    )


def test_the_skill_validates_with_the_tools_own_rules_not_a_copy_that_drifted():
    assert (SKILL / "ask_user_rules.py").read_bytes() == (ROOT / "src-tauri/src-python/lens/mcp/ask_user.py").read_bytes()


def test_skill_md_names_itself_and_says_when_to_use_it():
    text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
    head = text.split("---")[1]
    assert "name: lens-commands" in head
    assert "description: " in head and "questions" in head
    assert "lens-cmd ask" in text
    assert "lens_command.py" not in text
    assert len(text) < 3000  # every agent that loads it pays for its length


def test_lens_cmd_ask_matches_fixture_and_works_offline_on_windows(tmp_path, capsys, monkeypatch):
    from lens import cli

    monkeypatch.setattr(cli, "_supports_unix_peer_socket", lambda: False)
    monkeypatch.delenv("LENS_CDP_URL", raising=False)
    questions = tmp_path / "questions.json"
    questions.write_text(json.dumps(FIXTURE["input"]), encoding="utf-8")
    rc = cli.main(["ask", "--source", FIXTURE["source"], "--id", FIXTURE["id"], "--file", str(questions)])
    assert rc == 0
    captured = capsys.readouterr()
    assert captured.out.strip() == FIXTURE["envelope"]
    assert captured.err == ""

    rc_bad = cli.main(["ask", "--source", "x" * 65, "--header", "H", "--question", "Q?", "--option", "a", "--option", "b"])
    assert rc_bad == 2
    assert "source:" in capsys.readouterr().err


def test_help_lists_every_command():
    result = run("--help")
    assert result.returncode == 0
    assert "ask" in result.stdout and "thread" in result.stdout
    assert "<command> --help" in result.stdout


def test_the_script_prints_exactly_the_shared_fixture(tmp_path):
    questions = tmp_path / "questions.json"
    questions.write_text(json.dumps(FIXTURE["input"]), encoding="utf-8")
    result = run("ask", "--source", FIXTURE["source"], "--id", FIXTURE["id"], "--file", str(questions))
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == FIXTURE["envelope"]


@pytest.mark.parametrize("case", CASES["ask_user"], ids=lambda case: case["name"])
def test_ask_accepts_and_refuses_exactly_as_the_tool_does(case):
    result = run("ask", "--source", "auditor", "--id", "ask_case", "--file", "-", stdin=json.dumps(case["args"]))
    if not case["ok"]:
        assert result.returncode == 2
        assert case["error"] in result.stderr
        assert result.stdout == ""
        return
    assert result.returncode == 0, result.stderr
    command = json.loads(result.stdout)
    assert list(command) == ["type", "source", "payload"]
    assert (command["type"], command["source"], command["payload"]["id"]) == ("ask-user", "auditor", "ask_case")
    arguments = {key: value for key, value in command["payload"].items() if key != "id"}
    call = ask_user.validate_ask_user(arguments)
    assert [question.id for question in call.questions] == case["question_ids"]


def test_one_question_from_flags_and_a_fresh_set_id():
    result = run("ask", "--source", "auditor", "--header", "Deploy", "--question", "Ship tonight?",
                 "--option", "Yes (Recommended)", "--option", "Wait", "--multi")
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)["payload"]
    assert payload["id"].startswith("ask_") and len(payload["id"]) == 16
    assert payload["questions"][0]["multiSelect"] is True
    ask_user.validate_ask_user({key: value for key, value in payload.items() if key != "id"})


@pytest.mark.parametrize(
    ("args", "error"),
    [
        (["--source", "x" * 65], "source:"),
        (["--source", "two\nlines"], "source:"),
        (["--id", "has space"], "--id:"),
        (["--id", "y" * 65], "--id:"),
    ],
)
def test_the_envelope_rules_every_type_shares(args, error):
    result = run("ask", *args, "--header", "H", "--question", "Q?", "--option", "a", "--option", "b")
    assert result.returncode == 2
    assert error in result.stderr


def test_thread_hands_its_arguments_to_lens_thread_unchanged(tmp_path):
    stub = tmp_path / "lens_thread.py"
    stub.write_text("import json, sys\nprint(json.dumps(sys.argv[1:]))\nraise SystemExit(7)\n", encoding="utf-8")
    result = run("thread", "--home", "/data/lens", "reply", "T-63/TH-1", "--who", "auditor",
                 env={"LENS_THREAD_SCRIPT": str(stub)})
    assert result.returncode == 7
    assert json.loads(result.stdout) == ["--home", "/data/lens", "reply", "T-63/TH-1", "--who", "auditor"]


def test_thread_finds_lens_thread_in_the_checkout_it_lives_in():
    result = run("thread", "--help", env={"LENS_THREAD_SCRIPT": ""})
    # The real lens_thread.py answers --help (argparse) from this checkout.
    assert result.returncode == 0, result.stderr
    assert "history" in result.stdout and "reply" in result.stdout
