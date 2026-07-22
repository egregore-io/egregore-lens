"""claude policy — daemon-pty terminal; STEER via pty injection.

Claude Code natively treats text typed into its TUI mid-turn as steering
context (verified live 2026-07-11: the harness.prompt lane is pure QUEUE —
peter finished counting to forty before the probe delivered). Writing the
message into the agent's pty is the mid-turn lane.
"""

STEER_VIA_PTY = True
