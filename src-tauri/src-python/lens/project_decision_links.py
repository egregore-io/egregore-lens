"""Compile a saved review table using only the existing C43 and C45 verbs."""
from __future__ import annotations

import hashlib
from pathlib import Path

from lens.project_decision_rows import _row_key, plan_decision_rows
from lens.project_document_rules import check_page


async def _resolve_asker_id(client, page: dict, project: str, who: str) -> str:
    """Resolve the decision requester to a durable agent identity when possible."""
    from lens.domains.projects._agent_identity import (
        LiveAgentSnapshot,
        LiveNexusAgent,
        is_durable_agent_id,
        match_live_agent,
    )

    candidate = None
    saved_recipient = None
    try:
        ownership = await client.invoke("comments.file_owner_get", {"path": page["path"]})
        if (
            isinstance(ownership, dict)
            and not ownership.get("explicitly_cleared")
            and ownership.get("project_id") in (None, project)
        ):
            owner = ownership.get("owner")
            if isinstance(owner, dict) and owner.get("kind") == "agent" and not owner.get("direct"):
                recipient = owner.get("recipient")
                if isinstance(recipient, dict) and isinstance(recipient.get("target_id"), str) and recipient["target_id"].strip():
                    candidate = recipient["target_id"].strip()
                    saved_recipient = recipient
                elif isinstance(owner.get("id"), str) and owner["id"].strip():
                    candidate = owner["id"].strip()
            elif not owner and isinstance(page.get("owner"), str) and page["owner"].strip():
                candidate = page["owner"].strip()
    except Exception:
        pass

    live_agents = None

    async def resolve_live(name: str):
        nonlocal live_agents
        clean = name.strip().removeprefix("@")
        if is_durable_agent_id(clean):
            return clean
        if live_agents is None:
            live_agents = []
            try:
                members_res = await client.invoke("nexus.members", {})
                raw_members = members_res.get("members") if isinstance(members_res, dict) else []
                if isinstance(raw_members, list):
                    for row in raw_members:
                        if not isinstance(row, dict):
                            continue
                        if row.get("remote") is True or (isinstance(row.get("node"), str) and row["node"].strip()):
                            continue
                        kind = str(row.get("kind") or "").strip().lower()
                        agent = str(row.get("agent") or "").strip().lower()
                        if kind == "human" or kind.endswith(".human") or agent in ("human", "egregore"):
                            continue
                        aid = str(row.get("agentId") or row.get("agent_id") or "").strip()
                        if aid and not any(ch.isspace() for ch in aid):
                            live_agents.append(
                                LiveNexusAgent(
                                    agent_id=aid,
                                    name=str(row.get("name") or "").strip(),
                                    presence=str(row.get("presence") or "").strip().lower(),
                                )
                            )
            except Exception:
                pass
        matched = match_live_agent(clean, LiveAgentSnapshot(agents=tuple(live_agents)))
        return matched.agent_id if matched is not None else None

    links = []
    try:
        detail = await client.invoke("projects.get_project", {"project_id": project})
        links = [
            link for link in (detail.get("runtime_links") or [])
            if isinstance(link, dict)
            and link.get("project_id") == project
        ]
    except Exception:
        pass

    def resolve_link(name: str, recipient=None):
        if not isinstance(name, str) or not name.strip():
            return None
        trimmed = name.strip().removeprefix("@")
        exact = [link for link in links if link.get("target_id") == trimmed]
        if recipient:
            matches = [
                link for link in exact
                if all(link.get(key) == recipient.get(key) for key in ("project_id", "kind", "source"))
            ]
        else:
            matches = exact or [
                link for link in links
                if link.get("kind") == "nexus-agent"
                and str((link.get("metadata") or {}).get("label", "")).strip().casefold() == trimmed.casefold()
            ]
        if len(matches) != 1 or not matches[0].get("source") or matches[0].get("kind") != "nexus-agent":
            return None
        target = matches[0]["target_id"]
        return target if sum(link.get("target_id") == target for link in links) == 1 else None

    if candidate:
        if saved_recipient is None:
            resolved = await resolve_live(candidate)
            if resolved:
                return resolved
        resolved = resolve_link(candidate, saved_recipient)
        if resolved:
            return resolved

    # Retain the original requester attribution when the file/page owner cannot be resolved.
    resolved_who = await resolve_live(who) or resolve_link(who)
    return resolved_who or who


async def _records(client, project_id: str, document_id: str, sources: tuple[str, ...]):
    results = {}
    cursor = None
    seen = set()
    allowed_sources = set(sources)
    while True:
        page = await client.invoke("projects.action_decisions_list", {
            "project_id": project_id, "cursor": cursor, "limit": 50,
        })
        for record in page["decisions"]:
            if record["project_id"] != project_id:
                raise ValueError("Decision list returned a different project")
            if record["context"] not in allowed_sources:
                continue
            key = _row_key(project_id, document_id, record["title"])
            if key in results:
                raise ValueError("Multiple Board records match the same page question")
            results[key] = record
        if not page["has_more"]:
            return results
        cursor = page["next_cursor"]
        if not cursor or cursor in seen:
            raise ValueError("Invalid Board cursor")
        seen.add(cursor)


async def link_decisions(client, *, home: Path, project: str, slug: str,
                         expected_sha256: str, who: str) -> dict:
    """A local writer lock spans list, create and guarded page replacement.

    The frozen C43 source and title make a partial run recoverable. Never retry
    a failed create here or infer an answer from the original proposal.
    """
    try:
        import fcntl
    except ImportError:
        raise ValueError("Linking page decisions is unavailable on this platform.") from None
    from lens.project_document_watch import _directory

    target = {"project_id": project, "kind": "plans", "slug": slug}
    directory = home / "cache" / "page-decisions"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with _directory(directory) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("Another page is linking decisions in this profile") from None
        page = await client.invoke("projects.project_doc_read", target)
        if any(page[k] != v for k, v in target.items()):
            raise ValueError("Page does not match its project and slug")
        content = page["content"]
        if page["sha256"] != expected_sha256 or hashlib.sha256(content.encode()).hexdigest() != expected_sha256:
            raise ValueError("Page changed. Check the current revision before linking decisions.")
        issues = [issue for issue in check_page(content) if issue.level == "error"]
        if issues:
            raise ValueError(f"Correct the source at line {issues[0].line} before linking decisions")
        document_id = f"plans/{slug}.md"
        canonical_uri = f"lens://project/{project}/plans/{slug}"
        source = f"Review questions in {canonical_uri}"
        legacy_source = f"Review questions in {document_id}"
        records = await _records(client, project, document_id, (source, legacy_source))

        def plan():
            return plan_decision_rows(content, project_id=project, document_id=document_id, decisions=records)

        draft = plan()
        if len(draft.pending) > 32:
            raise ValueError("Link at most 32 new questions per revision")
        asker = await _resolve_asker_id(client, page, project, who) if draft.pending else who
        for row in draft.pending:
            records[row.key] = await client.invoke("projects.action_decision_create", {
                "project_id": project, "title": row.question, "context": source,
                "recommendation": row.proposal, "asker": {"kind": "agent", "id": asker},
            })
        linked = plan()
        if linked.pending:
            raise ValueError("Missing decision receipt")
        if linked.changed:
            page = await client.invoke("projects.project_doc_write", {
                **target, "expected_sha256": linked.base_sha256, "author": who,
                "content": linked.content,
            })
        return {"sha256": page["sha256"], "changed": linked.changed,
                "decisions": [{"line": row.line, "id": row.decision_id, "ref": row.ref}
                              for row in linked.rows]}
