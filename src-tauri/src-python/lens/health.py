"""Boot probe — the one trivial command that proves the registration spine."""

from __future__ import annotations

from typing import TYPE_CHECKING

from lens.runtime.command import CommandService, register_command

if TYPE_CHECKING:
    from pytauri import AppHandle


class Health(CommandService):
    name = "health"

    @register_command
    async def ping(self, app_handle: "AppHandle") -> dict:  # wire: health.ping
        return {"ok": True}
