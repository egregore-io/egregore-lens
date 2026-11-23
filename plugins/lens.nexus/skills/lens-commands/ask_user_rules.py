"""The Lens ask-user tool family (C44): input validation and results.

An agent calls ``lens_ask_user`` to ask the user one to four questions. The
call is validated here and returns AT ONCE with a set id: it never blocks and
never answers for the user. Lens renders the questions from the agent's own
transcript row (the tool call row carries the input and this result), and the
user's answers come back to the agent as an ordinary chat message:

    [lens_ask_user <set id> · answers]
    <header>: <answer>
    ```answers
    {"status": "accept", "answers": {"<question id>": "<label>" | ["<label>", ...] | "<free text>"}}
    ```

``lens_reply_to_question`` lets the agent answer the user inside one
question's thread; Lens shows the text under that question.

Standard library only: no Lens services, no data home, no network.
"""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

ASK_USER_TOOL = "lens_ask_user"
REPLY_TO_QUESTION_TOOL = "lens_reply_to_question"

MAX_QUESTIONS = 4
MIN_OPTIONS = 2
MAX_OPTIONS = 4
MAX_QUESTION_CHARS = 300
MAX_HEADER_CHARS = 12
MAX_LABEL_CHARS = 60
MAX_DESCRIPTION_CHARS = 160
MAX_REPLY_CHARS = 2000
MIN_EXPIRY_SECONDS = 30
MAX_EXPIRY_SECONDS = 86_400

_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
_SET_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
# A tag opener (`<b`, `</b`, `<!--`) is HTML; a `<` followed by a space or a
# digit in prose ("2 < 3", "a < b") is not.
_HTML = re.compile(r"</?[A-Za-z!]")
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_RECOMMENDED = re.compile(r"\s*\(recommended\)\s*$", re.IGNORECASE)
_RESERVED_LABELS = {"other", "other…", "other..."}

_ASK_KEYS = {"questions", "expires_in_seconds", "mode"}
_QUESTION_KEYS = {"question", "header", "options", "multiSelect", "id"}
_OPTION_KEYS = {"label", "description"}
_REPLY_KEYS = {"set_id", "question_id", "text"}


class AskUserInputError(ValueError):
    """The call does not match the tool's input shape; the message says why."""


@dataclass(frozen=True)
class AskUserOption:
    label: str
    description: str | None
    recommended: bool


@dataclass(frozen=True)
class AskUserQuestion:
    id: str
    header: str
    question: str
    multi_select: bool
    options: tuple[AskUserOption, ...]


@dataclass(frozen=True)
class AskUserCall:
    questions: tuple[AskUserQuestion, ...]
    expires_in_seconds: int | None
    mode: str


@dataclass(frozen=True)
class ReplyToQuestionCall:
    set_id: str
    question_id: str
    text: str


def _refuse_unknown(value: dict[str, Any], allowed: set[str], where: str) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise AskUserInputError(f"{where}: unknown field(s) {', '.join(unknown)}")


def _text(value: Any, where: str, *, limit: int, multiline: bool, required: bool = True) -> str:
    if not isinstance(value, str):
        raise AskUserInputError(f"{where}: must be a string")
    text = value.strip()
    if required and not text:
        raise AskUserInputError(f"{where}: must not be empty")
    if len(text) > limit:
        raise AskUserInputError(f"{where}: at most {limit} characters")
    if _HTML.search(text):
        raise AskUserInputError(f"{where}: HTML is not allowed; write plain text")
    if not multiline and ("\n" in text or "\r" in text):
        raise AskUserInputError(f"{where}: must be one line")
    if _CONTROL.search(text):
        raise AskUserInputError(f"{where}: control characters are not allowed")
    return text


def _option(value: Any, where: str) -> AskUserOption:
    if not isinstance(value, dict):
        raise AskUserInputError(f"{where}: must be an object with a label")
    _refuse_unknown(value, _OPTION_KEYS, where)
    raw = value.get("label")
    if not isinstance(raw, str):
        raise AskUserInputError(f"{where}.label: must be a string")
    recommended = bool(_RECOMMENDED.search(raw))
    label = _text(_RECOMMENDED.sub("", raw), f"{where}.label", limit=MAX_LABEL_CHARS, multiline=False)
    if label.casefold() in _RESERVED_LABELS:
        raise AskUserInputError(f"{where}.label: Lens adds the Other choice itself; do not include it")
    description = None
    if value.get("description") is not None:
        description = _text(
            value["description"],
            f"{where}.description",
            limit=MAX_DESCRIPTION_CHARS,
            multiline=False,
            required=False,
        ) or None
    return AskUserOption(label=label, description=description, recommended=recommended)


def validate_ask_user(arguments: Any) -> AskUserCall:
    """Validate ``lens_ask_user`` input, or raise :class:`AskUserInputError`."""
    if not isinstance(arguments, dict):
        raise AskUserInputError("arguments: must be an object with questions")
    _refuse_unknown(arguments, _ASK_KEYS, "arguments")
    mode = arguments.get("mode", "interactive")
    if mode not in ("interactive", "sterile"):
        raise AskUserInputError("mode: must be interactive or sterile")
    raw_questions = arguments.get("questions")
    if not isinstance(raw_questions, list) or not (1 <= len(raw_questions) <= MAX_QUESTIONS):
        raise AskUserInputError(f"questions: between 1 and {MAX_QUESTIONS} questions")
    parsed: list[tuple[str | None, str, str, bool, tuple[AskUserOption, ...]]] = []
    seen_text: set[str] = set()
    for index, raw in enumerate(raw_questions):
        where = f"questions[{index}]"
        if not isinstance(raw, dict):
            raise AskUserInputError(f"{where}: must be an object")
        _refuse_unknown(raw, _QUESTION_KEYS, where)
        question = _text(raw.get("question"), f"{where}.question", limit=MAX_QUESTION_CHARS, multiline=True)
        header = _text(raw.get("header"), f"{where}.header", limit=MAX_HEADER_CHARS, multiline=False)
        multi = raw.get("multiSelect", False)
        if not isinstance(multi, bool):
            raise AskUserInputError(f"{where}.multiSelect: must be true or false")
        question_id = raw.get("id")
        if question_id is not None and (not isinstance(question_id, str) or not _ID.fullmatch(question_id)):
            raise AskUserInputError(f"{where}.id: 1-32 letters, digits, '_' or '-'")
        raw_options = raw.get("options")
        if not isinstance(raw_options, list) or not (MIN_OPTIONS <= len(raw_options) <= MAX_OPTIONS):
            raise AskUserInputError(f"{where}.options: between {MIN_OPTIONS} and {MAX_OPTIONS} options")
        options = tuple(_option(option, f"{where}.options[{n}]") for n, option in enumerate(raw_options))
        labels = [option.label.casefold() for option in options]
        if len(set(labels)) != len(labels):
            raise AskUserInputError(f"{where}.options: labels must be unique")
        if not multi and sum(option.recommended for option in options) > 1:
            raise AskUserInputError(f"{where}.options: at most one (Recommended) option on a single-choice question")
        key = question.casefold()
        if key in seen_text:
            raise AskUserInputError(f"{where}.question: questions must be unique")
        seen_text.add(key)
        parsed.append((question_id, header, question, multi, options))
    given = [entry[0] for entry in parsed if entry[0] is not None]
    if len(set(given)) != len(given):
        raise AskUserInputError("questions: each id must be unique")
    used = set(given)
    questions: list[AskUserQuestion] = []
    for question_id, header, question, multi, options in parsed:
        if question_id is None:
            n = 1
            while f"q{n}" in used:
                n += 1
            question_id = f"q{n}"
            used.add(question_id)
        questions.append(
            AskUserQuestion(id=question_id, header=header, question=question, multi_select=multi, options=options)
        )
    expires = arguments.get("expires_in_seconds")
    if expires is not None:
        if isinstance(expires, bool) or not isinstance(expires, int) or not (
            MIN_EXPIRY_SECONDS <= expires <= MAX_EXPIRY_SECONDS
        ):
            raise AskUserInputError(
                f"expires_in_seconds: a whole number from {MIN_EXPIRY_SECONDS} to {MAX_EXPIRY_SECONDS}"
            )
    return AskUserCall(questions=tuple(questions), expires_in_seconds=expires, mode=mode)


def validate_reply_to_question(arguments: Any) -> ReplyToQuestionCall:
    """Validate ``lens_reply_to_question`` input, or raise :class:`AskUserInputError`."""
    if not isinstance(arguments, dict):
        raise AskUserInputError("arguments: must be an object with set_id, question_id and text")
    _refuse_unknown(arguments, _REPLY_KEYS, "arguments")
    set_id = arguments.get("set_id")
    if not isinstance(set_id, str) or not _SET_ID.fullmatch(set_id):
        raise AskUserInputError("set_id: the set_id returned by lens_ask_user")
    question_id = arguments.get("question_id")
    if not isinstance(question_id, str) or not _ID.fullmatch(question_id):
        raise AskUserInputError("question_id: one of the question_ids returned by lens_ask_user")
    text = _text(arguments.get("text"), "text", limit=MAX_REPLY_CHARS, multiline=True)
    return ReplyToQuestionCall(set_id=set_id, question_id=question_id, text=text)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def ask_user_result(call: AskUserCall, *, now: datetime | None = None) -> dict[str, Any]:
    """The immediate tool result: pending, with the ids the agent needs later."""
    set_id = f"ask_{secrets.token_hex(6)}"
    moment = now or datetime.now(timezone.utc)
    expires_at = _iso(moment + timedelta(seconds=call.expires_in_seconds)) if call.expires_in_seconds else None
    arrive = (
        f"The user may override {call.mode} mode. Sterile mode sends nothing. In interactive mode an explicit "
        f"post arrives as [lens_ask_user {set_id} · answers] with an answers JSON block keyed by question id. "
        "Skipped questions are omitted. Dismissal is local. "
        f"Reply to [lens_ask_user {set_id} · question <id>] using lens_reply_to_question."
    )
    if expires_at:
        arrive += f" If no answer has arrived by {expires_at}, treat the set as cancel."
    return {
        "tool": ASK_USER_TOOL,
        "status": "pending",
        "mode": call.mode,
        "set_id": set_id,
        "question_ids": [question.id for question in call.questions],
        "expires_at": expires_at,
        "answers_arrive_as": arrive,
    }


def reply_to_question_result(call: ReplyToQuestionCall) -> dict[str, Any]:
    return {"tool": REPLY_TO_QUESTION_TOOL, "status": "shown", "set_id": call.set_id, "question_id": call.question_id}


def _option_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "additionalProperties": False,
        "required": ["label"],
        "properties": {
            "label": {
                "type": "string",
                "description": "1-5 words. End ONE label with ' (Recommended)' to mark your recommendation.",
            },
            "description": {"type": "string", "description": "One line explaining the choice."},
        },
    }


ASK_USER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["questions"],
    "properties": {
        "mode": {
            "type": "string",
            "enum": ["interactive", "sterile"],
            "default": "interactive",
            "description": "Interactive allows explicit posts. Sterile displays locally. The user can override either.",
        },
        "questions": {
            "type": "array",
            "minItems": 1,
            "maxItems": MAX_QUESTIONS,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["question", "header", "options"],
                "properties": {
                    "id": {"type": "string", "description": "Optional stable id (letters, digits, _ or -)."},
                    "question": {"type": "string", "description": "The full question, plain text."},
                    "header": {"type": "string", "description": f"Short chip label, at most {MAX_HEADER_CHARS} characters."},
                    "multiSelect": {"type": "boolean", "default": False},
                    "options": {
                        "type": "array",
                        "minItems": MIN_OPTIONS,
                        "maxItems": MAX_OPTIONS,
                        "items": _option_schema(),
                    },
                },
            },
        },
        "expires_in_seconds": {
            "type": "integer",
            "minimum": MIN_EXPIRY_SECONDS,
            "maximum": MAX_EXPIRY_SECONDS,
            "description": "Optional. Without it the questions wait until the user answers or dismisses them.",
        },
    },
}

REPLY_TO_QUESTION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["set_id", "question_id", "text"],
    "properties": {
        "set_id": {"type": "string"},
        "question_id": {"type": "string"},
        "text": {"type": "string", "description": f"Plain text, at most {MAX_REPLY_CHARS} characters."},
    },
}

ASK_USER_DESCRIPTION = (
    "Show 1-4 questions together in one Lens chat card. Supply 2-4 options per question with brief descriptions. "
    "Lens adds Other and Skip. The user can discuss individual questions and post their answers together. "
    "Returns immediately with a set_id and question_ids. Pass mode=sterile for display only. Plain text only."
)

REPLY_TO_QUESTION_DESCRIPTION = (
    "Reply inside the thread of one question you asked with lens_ask_user, when the user discussed that question "
    "(their message starts with [lens_ask_user <set_id> · question <id>]). Lens shows your text under that "
    "question. This does not answer or change the question."
)
