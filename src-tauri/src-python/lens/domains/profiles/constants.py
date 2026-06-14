"""Profiles domain constants."""

from __future__ import annotations

DEFAULT_PROFILE_ID: str = "default"
DEFAULT_SCAFFOLD_PROFILE_ID: str = "default"

DEFAULT_INSTRUCTIONS_FALLBACK: str = (
    "You are a helpful assistant running inside a desktop app."
)

DEFAULT_SCAFFOLD_INSTRUCTIONS: str = """# Scaffold Instruction Profile

Scaffolds are durable workspace surfaces. Use them deliberately:

- Prefer scaffold operations for state that should remain visible or recoverable.
- Treat scaffold failures as information. Read the failure, adjust the arguments,
  and retry only when the corrected call is clear.
- If a write/edit operation fails because required content is missing, re-read the
  target and send a smaller, explicit patch or content payload.
- If a shell command reports a wrapper failure but the shell surface contains
  output, inspect the shell scaffold before retrying the same command.
- If repeated tool calls fail, pause and explain what failed before trying a new
  path.
"""
