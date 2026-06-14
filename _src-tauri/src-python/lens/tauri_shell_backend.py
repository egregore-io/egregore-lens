"""TauriShellBackend — egregore Shell scaffold backend that forks subprocesses
on the Rust side via lens.ext_mod.shell_run.

Drop-in replacement for SubprocessBackend with the same Protocol contract:
`run(command, cwd, timeout) -> CommandEntry`. The actual fork happens in
Rust (std::process::Command), so the child is owned by the desktop process
tree, not by the Python interpreter. Setup for future Tauri-native
features (permission scoping, streaming) without changing the call site.

Failures are encoded in the returned CommandEntry — never raised — to
match the SubprocessBackend contract that egregore Shell relies on.
"""

from __future__ import annotations

import logging
from datetime import datetime

from egregore.core.context_scaffolds.builtins.shell_scaffold.shell_state import (
    CommandEntry,
)

logger = logging.getLogger(__name__)


class TauriShellBackend:
    """Shell execution via the Rust pyfunction lens.ext_mod.shell_run.

    Args:
        shell_executable: Shell binary used to interpret the command
            string. Defaults to /bin/bash.
    """

    def __init__(self, shell_executable: str = "/bin/bash"):
        self._shell = shell_executable
        # Lazy-import the Rust extension. Imports of `lens.ext_mod` only
        # succeed inside the running Tauri app (pytauri loads the
        # extension at boot via the entry point). Letting the import
        # fail here at class instantiation gives a clearer error than
        # crashing on first run().
        try:
            from lens.ext_mod import shell_run  # type: ignore
            self._shell_run = shell_run
        except ImportError as e:
            raise RuntimeError(
                "TauriShellBackend requires the lens Tauri extension to be "
                "loaded. This backend can only be used inside the running "
                "Lens desktop app, not standalone Python."
            ) from e

    def run(self, command: str, cwd: str, timeout: int) -> CommandEntry:
        ts = datetime.now().isoformat()
        try:
            result = self._shell_run(
                command,
                cwd,
                int(max(timeout, 1)),
                self._shell,
            )
            return CommandEntry(
                input=command,
                output=str(result.get("stdout", "")),
                error=str(result.get("stderr", "")),
                exit_code=int(result.get("exit_code", -1)),
                working_directory=cwd,
                timestamp=ts,
            )
        except Exception as e:
            logger.exception("TauriShellBackend.run failed")
            return CommandEntry(
                input=command,
                output="",
                error=f"Backend execution error: {e}",
                exit_code=-1,
                working_directory=cwd,
                timestamp=ts,
            )
