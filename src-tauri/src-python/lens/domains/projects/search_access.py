"""Project search scope for a caller already authenticated by the local host."""
from __future__ import annotations

from lens.domains.board.store import batch_project_active_reviews_conn
from lens.domains.projects._agent_identity import _is_human_member, _is_remote_member, is_durable_agent_id
from lens.stores.blocking import run_blocking
from lens.domains.projects.action_items import _read_connection, _snapshot


async def readable_project_ids(kind: str, actor_id: str, app_handle) -> set[str]:
    """Use only the local daemon roster, independently of the selected gateway."""
    from lens.runtime.command import dispatch

    sources = set()
    if kind == "agent" and is_durable_agent_id(actor_id):
        try:
            result = await dispatch("nexus.members", {"expectedGatewayUrl": "bridge://local"}, app_handle)
            data = result.model_dump(by_alias=True) if hasattr(result, "model_dump") else result
        except Exception:
            data = None
        if isinstance(data, dict) and isinstance(data.get("members"), list) and any(
            isinstance(row, dict) and row.get("agentId") == actor_id
            and not _is_remote_member(row) and not _is_human_member(row)
            for row in data["members"]
        ):
            sources.add("bridge://local")
            origin = data.get("localGatewayOrigin")
            if isinstance(origin, str) and origin:
                sources.add(origin)
    return await run_blocking(lambda: _allowed_project_ids(kind, actor_id, sources))


def _allowed_project_ids(kind: str, actor_id: str, sources: set[str]) -> set[str]:
    """Read memberships and ticket assignments from one snapshot.

    Only the host supplies the verified kind, identity and local gateway.
    Project labels, agent display names and historical reviewers confer no access.
    """
    if not isinstance(actor_id, str) or not actor_id.strip():
        return set()
    if kind != "user" and (kind != "agent" or not is_durable_agent_id(actor_id)):
        return set()

    with _read_connection() as conn, _snapshot(conn):
        projects = {row[0] for row in conn.execute("SELECT id FROM projects")}
        if kind == "user":
            return projects

        allowed = set()
        for gateway_url in sources:
            allowed.update(row[0] for row in conn.execute(
                """
                SELECT project_id FROM project_runtime_links
                WHERE kind = 'nexus-agent' AND source = ? AND target_id = ?
                  AND ((provider_id IS NULL AND integration_id IS NULL)
                       OR (provider_id = 'lens.nexus' AND integration_id = 'nexus'))
                """,
                (gateway_url, actor_id),
            ))

        # The board mirrors Projects tickets, including their current assignee.
        # A reviewed_by link alone survives reassignment. Use the board's
        # projection to check the reviewer on the current round.
        candidates = {}
        for item_id, project_id, owner in conn.execute(
            """
            SELECT b.id, b.project_id, b.owner
            FROM board_items b LEFT JOIN action_items a ON a.id = b.id
            WHERE b.type = 'ticket' AND b.project_id IS NOT NULL AND a.archived_at IS NULL
              AND json_extract(b.metadata_json, '$.workShape') IS NOT 'general'
              AND (b.owner = ? OR b.id IN (
                  SELECT from_id FROM board_links
                  WHERE kind = 'reviewed_by' AND to_type = 'agent' AND to_ref = ?
              ))
            """,
            (actor_id, actor_id),
        ):
            if owner == actor_id:
                allowed.add(project_id)
            else:
                candidates[item_id] = project_id
        if candidates:
            reviews = batch_project_active_reviews_conn(conn, list(candidates))
            for item_id, review in reviews.items():
                if review["state"] == "active" and review["reviewerId"] == actor_id:
                    allowed.add(candidates[item_id])
        return projects & allowed
