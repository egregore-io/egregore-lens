from __future__ import annotations

from .base import Resource


class EventsResource(Resource):
    """Raw event-stream factory; rendering remains an integration concern."""

    def bind_session(
        self, *, name: str, agent_id: str, session_id: str
    ):
        return self._client.sessions.bind(
            name=name, agent_id=agent_id, session_id=session_id
        )
