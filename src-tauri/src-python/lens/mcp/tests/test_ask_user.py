"""The Lens ask-user tool family (C44): validation, results and the MCP server.

The tool never touches Lens services or a data home: it validates the call and
returns at once. The question set reaches the user through the agent's own
transcript row; answers come back as an ordinary chat message.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path

import pytest

from lens.mcp import ask_user
from lens.mcp import ask_server

_CASES = json.loads(
    (Path(__file__).resolve().parents[5] / "src" / "testing" / "fixtures" / "askUser" / "ask-user-cases.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("case", _CASES["ask_user"], ids=lambda case: case["name"])
def test_ask_user_validation_matches_the_shared_cases(case):
    if case["ok"]:
        call = ask_user.validate_ask_user(case["args"])
        assert [question.id for question in call.questions] == case["question_ids"]
        for question_id, labels in case.get("recommended", {}).items():
            question = next(q for q in call.questions if q.id == question_id)
            assert [option.label for option in question.options if option.recommended] == labels
        for question_id, labels in case.get("labels", {}).items():
            question = next(q for q in call.questions if q.id == question_id)
            assert [option.label for option in question.options] == labels
    else:
        with pytest.raises(ask_user.AskUserInputError) as error:
            ask_user.validate_ask_user(case["args"])
        assert case["error"] in str(error.value)


@pytest.mark.parametrize("case", _CASES["reply_to_question"], ids=lambda case: case["name"])
def test_reply_validation_matches_the_shared_cases(case):
    if case["ok"]:
        reply = ask_user.validate_reply_to_question(case["args"])
        assert reply.text == case["args"]["text"].strip()
    else:
        with pytest.raises(ask_user.AskUserInputError) as error:
            ask_user.validate_reply_to_question(case["args"])
        assert case["error"] in str(error.value)


def test_non_object_arguments_are_refused():
    for value in (None, [], "questions", 3):
        with pytest.raises(ask_user.AskUserInputError):
            ask_user.validate_ask_user(value)  # type: ignore[arg-type]
        with pytest.raises(ask_user.AskUserInputError):
            ask_user.validate_reply_to_question(value)  # type: ignore[arg-type]


def test_ask_result_is_pending_with_a_fresh_set_id_and_no_answers():
    call = ask_user.validate_ask_user(_CASES["ask_user"][0]["args"])
    first = ask_user.ask_user_result(call, now=datetime(2026, 11, 22, 10, 0, tzinfo=timezone.utc))
    second = ask_user.ask_user_result(call, now=datetime(2026, 11, 22, 10, 0, tzinfo=timezone.utc))
    assert first["status"] == "pending"
    assert first["tool"] == ask_user.ASK_USER_TOOL
    assert re.fullmatch(r"ask_[0-9a-f]{12}", first["set_id"])
    assert first["set_id"] != second["set_id"]
    assert first["question_ids"] == ["q1"]
    assert first["expires_at"] is None
    # The tool never answers for the user: no answers key, no recommended fill.
    assert "answers" not in first
    assert "[lens_ask_user " + first["set_id"] + " · answers]" in first["answers_arrive_as"]


def test_expiry_is_reported_as_an_absolute_deadline():
    call = ask_user.validate_ask_user(_CASES["ask_user"][1]["args"])
    result = ask_user.ask_user_result(call, now=datetime(2026, 11, 22, 10, 0, tzinfo=timezone.utc))
    assert result["expires_at"] == "2026-11-22T10:10:00Z"
    assert "cancel" in result["answers_arrive_as"]


def test_reply_result_names_the_thread_it_was_shown_in():
    reply = ask_user.validate_reply_to_question(_CASES["reply_to_question"][0]["args"])
    assert ask_user.reply_to_question_result(reply) == {
        "tool": ask_user.REPLY_TO_QUESTION_TOOL,
        "status": "shown",
        "set_id": "ask_0123456789ab",
        "question_id": "q1",
    }


def test_agent_declares_mode_and_receives_the_same_mode_in_the_receipt():
    args = _CASES["ask_user"][0]["args"]
    assert ask_user.validate_ask_user(args).mode == "interactive"
    call = ask_user.validate_ask_user({**args, "mode": "sterile"})
    result = ask_user.ask_user_result(call)
    assert result["mode"] == "sterile"
    assert "override" in result["answers_arrive_as"]
    assert "declined" not in result["answers_arrive_as"]
    for invalid in (None, "private", True):
        with pytest.raises(ask_user.AskUserInputError, match="mode"):
            ask_user.validate_ask_user({**args, "mode": invalid})


@pytest.mark.asyncio
async def test_server_lists_exactly_the_ask_tool_family():
    tools = await ask_server.handle_list_tools()
    assert [tool.name for tool in tools] == ["lens_ask_user", "lens_reply_to_question"]
    ask = tools[0]
    assert ask.inputSchema["properties"]["questions"]["minItems"] == 1
    assert ask.inputSchema["properties"]["questions"]["maxItems"] == 4
    assert ask.inputSchema["additionalProperties"] is False
    assert set(ask.inputSchema["properties"]["mode"]["enum"]) == {"interactive", "sterile"}


@pytest.mark.asyncio
async def test_server_call_returns_pending_json_and_refuses_bad_input():
    content = await ask_server.handle_call_tool("lens_ask_user", _CASES["ask_user"][0]["args"])
    payload = json.loads(content[0].text)
    assert payload["status"] == "pending"
    with pytest.raises(ask_user.AskUserInputError):
        await ask_server.handle_call_tool("lens_ask_user", {"questions": []})
    with pytest.raises(ask_user.AskUserInputError):
        await ask_server.handle_call_tool("lens_turn_status", {})


def test_server_module_never_constructs_lens_services():
    source = Path(ask_server.__file__).read_text(encoding="utf-8") + Path(ask_user.__file__).read_text(encoding="utf-8")
    assert "construct_services" not in source
    assert "lens.runtime" not in source
