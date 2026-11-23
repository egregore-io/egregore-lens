"""Lens commands for agents: build a Lens command envelope, or reach a Lens
comment thread. Nothing here sends a message: you send what it prints with
your normal Nexus send.

    python3 -I lens_command.py ask --source <you> --file questions.json
    python3 -I lens_command.py ask --source <you> --header Deploy \\
        --question "Ship tonight?" --option "Yes (Recommended)" --option "No"
    python3 -I lens_command.py thread history T-63/TH-1
    python3 -I lens_command.py thread --home <data> reply T-63/TH-1 --who <you> < reply.txt

A Lens command is one JSON object in a message body:
{"type": "<command type>", "source": "<who sent it>", "payload": {"id": "...", ...}}
(see plugins/lens.nexus/ui/lensCommands.md in Lens).

Standard library only. ``ask`` validates with ask_user_rules.py beside this
file, a byte-identical copy of the rules the lens_ask_user tool uses.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# -I leaves the script's directory off sys.path: load the rules beside us only.
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE))

import ask_user_rules as rules  # noqa: E402

MAX_COMMAND_BYTES = 65_536
_TYPE = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_SET_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
#: lens_thread.py inside a Lens checkout, found from this file's real path
#: (a symlinked skill) unless LENS_THREAD_SCRIPT names it.
_LENS_THREAD = Path("src-tauri/src-python/lens/domains/comments/lens_thread.py")


class CommandError(ValueError):
    """The command cannot be built; the message says why."""


def envelope(command_type: str, source: str, payload: dict) -> str:
    """One Lens command, by the rules every type shares, as one line of JSON."""
    if not _TYPE.fullmatch(command_type) or len(command_type) > 32:
        raise CommandError(f"type: kebab-case, at most 32 characters: {command_type!r}")
    source = source.strip()
    if not source or len(source) > 64 or _CONTROL.search(source):
        raise CommandError("source: one line, 1-64 characters (who is sending)")
    command_id = payload.get("id")
    if not isinstance(command_id, str) or not command_id or len(command_id) > 128 or re.search(r"\s", command_id):
        raise CommandError("payload.id: 1-128 characters, no spaces")
    body = json.dumps({"type": command_type, "source": source, "payload": payload},
                      ensure_ascii=False, separators=(",", ":"))
    if len(body.encode("utf-8")) > MAX_COMMAND_BYTES:
        raise CommandError(f"the command is longer than {MAX_COMMAND_BYTES} bytes")
    return body


def _questions_arguments(args: argparse.Namespace) -> dict:
    """The lens_ask_user arguments, from a file (or stdin) or the one-question flags."""
    if args.file is not None:
        if args.header or args.question or args.option:
            raise CommandError("give either --file or --header/--question/--option, not both")
        text = sys.stdin.read() if args.file == "-" else Path(args.file).read_text(encoding="utf-8")
        try:
            data = json.loads(text)
        except json.JSONDecodeError as error:
            raise CommandError(f"{args.file}: not JSON ({error.msg})") from None
        data = {"questions": data} if isinstance(data, list) else data
    else:
        if not (args.header and args.question and args.option):
            raise CommandError("give --file, or --header, --question and at least two --option")
        data = {"questions": [{
            "header": args.header,
            "question": args.question,
            "options": [{"label": label} for label in args.option],
            **({"multiSelect": True} if args.multi else {}),
        }]}
    if not isinstance(data, dict):
        raise CommandError("the questions file holds {\"questions\": [...]} or a list of questions")
    if args.mode is not None:
        data["mode"] = args.mode
    if args.expires is not None:
        data["expires_in_seconds"] = args.expires
    return data


def ask(args: argparse.Namespace) -> str:
    arguments = _questions_arguments(args)
    try:
        rules.validate_ask_user(arguments)
    except rules.AskUserInputError as error:
        raise CommandError(str(error)) from None
    set_id = args.id or f"ask_{secrets.token_hex(6)}"
    if not _SET_ID.fullmatch(set_id):
        raise CommandError("--id: 1-64 letters, digits, '_' or '-'")
    return envelope("ask-user", args.source, {"id": set_id, **arguments})


def _lens_thread_script() -> Path:
    named = os.environ.get("LENS_THREAD_SCRIPT")
    if named:
        return Path(named)
    for root in HERE.parents:
        candidate = root / _LENS_THREAD
        if candidate.is_file():
            return candidate
    raise CommandError(
        "Lens is not found beside this skill (install it as a link into the Lens checkout, or set "
        "LENS_THREAD_SCRIPT). The comment message itself carries the exact reply command."
    )


def thread(rest: list[str]) -> None:
    """Hand the arguments to lens_thread.py unchanged (same output, same exit code)."""
    script = _lens_thread_script()
    os.execv(sys.executable, [sys.executable, "-I", str(script), *rest])


COMMANDS = (
    ("ask", "print an ask-user command: 1-4 questions, 2-4 options each, shown as one Lens card"),
    ("thread", "read or reply on a Lens comment thread (history, reply; runs lens_thread.py)"),
)


def parser() -> argparse.ArgumentParser:
    top = argparse.ArgumentParser(
        prog="lens_command.py",
        description="Lens commands for agents. Prints a command for you to send; never sends.",
        epilog="Detail: python3 -I lens_command.py <command> --help",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = top.add_subparsers(dest="command", metavar="<command>")
    asking = sub.add_parser(
        "ask", help=COMMANDS[0][1],
        description=(
            "Print one ask-user Lens command. Send the printed line, unchanged and alone, as an "
            "ordinary message to the operator. Answers come back as a message starting "
            "[lens_ask_user <id> · answers]."
        ),
    )
    asking.add_argument("--source", default="agent", help="who is asking (your name or role)")
    asking.add_argument("--id", help="the set id answers will name (default: a new ask_<hex>)")
    asking.add_argument("--file", help='JSON: {"questions": [...]} as for lens_ask_user, or a list; - for stdin')
    asking.add_argument("--header", help="one question: its chip, at most 12 characters")
    asking.add_argument("--question", help="one question: the full question")
    asking.add_argument("--option", action="append", help="one question: an option (2-4); end one with (Recommended)")
    asking.add_argument("--multi", action="store_true", help="one question: allow several options")
    asking.add_argument("--mode", choices=("interactive", "sterile"), help="sterile: shown, nothing sent back")
    asking.add_argument("--expires", type=int, help="seconds until the questions count as cancelled")
    sub.add_parser("thread", help=COMMANDS[1][1], add_help=False)
    return top


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["thread"]:
        try:
            thread(argv[1:])
        except CommandError as error:
            print(f"lens_command thread: {error}", file=sys.stderr)
            return 2
    args = parser().parse_args(argv)
    if args.command is None:
        parser().print_help()
        return 2
    try:
        print(ask(args))
    except (CommandError, OSError) as error:
        print(f"lens_command {args.command}: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
