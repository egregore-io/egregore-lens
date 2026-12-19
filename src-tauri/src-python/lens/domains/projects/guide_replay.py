"""Read-only adapter from Board deliveries and missed events to trusted guide jobs."""
from __future__ import annotations

from contextlib import closing
from hashlib import sha256
import json
import sqlite3

from lens.domains.projects._helpers import _json_object, _validate_project_id
from lens.domains.projects.board_lane import LANE
from lens.domains.projects.coverage_sources import _OID, _Repository, _repositories, discover_coverage_sources
from lens.domains.projects.guide_updates import GuideUpdateRefused, plan_update, read_artifact
from lens.domains.projects.repo_branches import _GitFailed, RepoBranchesError
from lens.stores import scaffold_cache


def _wake(conn, project_id, event):
    # A hook intent has eventId, a Board event or its bus envelope has id.
    # Resolve the original event in this project. Never use the supplied payload.
    if isinstance(event, dict):
        event_id = event.get("eventId") or event.get("id")
    else:
        event_id = getattr(event, "id", None)
    if not isinstance(event_id, str) or not 0 < len(event_id) <= 128:
        return None
    row = conn.execute(
        """SELECT e.item_key, e.event_type, e.payload_json
           FROM board_events e JOIN board_items b ON e.item_key=b.id
           WHERE e.id=? AND e.lane=? AND b.project_id=? AND b.type='ticket'""",
        (event_id, LANE, project_id),
    ).fetchone()
    if not row:
        return None
    ticket, kind, payload = row
    if kind == "item.status_changed":
        return event_id, ticket
    if kind in ("link.added", "link.updated", "link.removed"):
        link = _json_object(_json_object(payload).get("link"))
        meta = _json_object(link.get("metadata"))
        if ((link.get("kind"), link.get("toType")) == ("implemented_in", "merge_commit")
                or link.get("kind") in ("approved_mockup", "mockup") or link.get("toType") == "mockup"
                or (meta.get("docKind") or meta.get("docType") or meta.get("doc_kind")) == "mockup"):
            return event_id, ticket
    return None


def _docs_only(repository, commit):
    # Compare with the first parent, including merge commits. An empty delta
    # or a documentation-only save must not recursively generate new pages.
    parents = repository.read("rev-list", "--parents", "-1", commit).split()[1:]
    base = [parents[0].decode("ascii")] if parents else ["--root"]
    paths = repository.read("diff-tree", "--no-commit-id", "--no-renames", "-r", "--name-only", "-z",
                            *base, commit).split(b"\0")
    return all(path.lower().endswith((b".md", b".mdx", b".rst", b".adoc")) for path in paths if path)


def _guide(repository, proof, guide):
    artifacts = []
    descriptors = []
    if len(guide["artifacts"]) != 3:
        raise GuideUpdateRefused("missing_evidence", "Link source, tests and the approved design.")
    for item in guide["artifacts"]:
        descriptor = {k: item[k] for k in ("role", "ref", "sha256", "excerpt")}
        if item["role"] == "design":
            descriptor.update(version=item["version"], raw=item["raw"])
            artifact = descriptor
        else:
            artifact = read_artifact(repository, commit=proof["commit"], path=item["ref"],
                                     role=item["role"], excerpt=item["excerpt"])
            if any(artifact[k] != item[k] for k in ("sha256", "commit", "blob", "raw") if k in item):
                raise GuideUpdateRefused("failed_verification", "The source changed.")
        artifacts.append(artifact)
        descriptors.append(descriptor)
    # Validate the extraction only. The publisher independently rereads sources,
    # checks the base revision, tests publication policy and records the result.
    plan_update(commit=proof["commit"], proof=proof, artifacts=artifacts, slug=guide["slug"],
                title=guide["title"], audience=guide["audience"], proposal=guide.get("proposal"))
    return {**guide, "artifacts": sorted(descriptors, key=lambda item: item["role"])}


def _operation(request):
    # Omit raw design bytes after validating their digest. Delivery ids and
    # timestamps are deliberately absent so replay and restart converge.
    guides = [{**guide, "artifacts": [{k: v for k, v in a.items() if k != "raw"} for a in guide["artifacts"]]}
              for guide in request["guides"]]
    stable = json.dumps({**request, "guides": guides}, sort_keys=True, separators=(",", ":"))
    return "guide-" + sha256(stable.encode()).hexdigest()


def _resolve(conn, project_id, binding, event_id):
    ticket, repo = binding["ticket_id"], binding["repository_id"]
    if not all(isinstance(key, str) and key.strip() for key in (ticket, repo)):
        raise ValueError("Bind one ticket and one repository.")
    commit, policy = binding.get("commit"), binding.get("policy", "preview")
    result = dict(ticket_id=ticket, repository_id=repo, commit=commit, event_id=event_id, request=None)
    if policy not in ("preview", "generated", "collaborative"):
        raise ValueError("Unsupported publishing policy.")
    if commit is not None and not _OID.fullmatch(commit):
        raise ValueError("A full commit is required.")
    if commit is None and (policy != "preview" or binding.get("exemption_reason") is not None):
        return dict(result, state="pin_required")
    rows = discover_coverage_sources(conn, project_id=project_id, repository_id=repo, ticket_id=ticket)
    if commit is not None:
        rows = [row for row in rows if row["commit"] == commit]
    else:
        rows = [row for row in rows if row["state"] != "removed_link"]
    if len(rows) != 1:
        return dict(result, state="ambiguous_merge" if rows else "missing_evidence")
    proof, = rows
    if proof["state"] != "verified":
        return dict(result, state=proof["state"])
    commit = result["commit"] = proof["commit"]
    repository = _Repository(_repositories(conn, project_id, repo)[repo])
    if _docs_only(repository, commit):
        return dict(result, state="documentation_only")
    reason = binding.get("exemption_reason")
    guides = binding.get("guides", [])
    if reason is not None:
        if guides or not reason.strip() or len(reason) > 500:
            raise ValueError("An exemption needs a reason and no guides.")
    elif not 1 <= len(guides) <= 32:
        raise ValueError("Choose one to 32 guides.")
    prepared = [_guide(repository, proof, g) for g in guides]
    prepared.sort(key=lambda g: (g["audience"], g["slug"]))
    if len({g["slug"] for g in prepared}) != len(prepared):
        raise ValueError("Each audience needs its own guide.")
    request = dict(project_id=project_id, repository_id=repo, ticket_id=ticket, commit=commit,
                   feature=binding["feature"], release=binding["release"], policy=policy,
                   guides=prepared, exemption_reason=reason)
    if binding.get("previous_id") is not None:
        request["previous_id"] = binding["previous_id"]
    request["operation_id"] = _operation(request)
    return dict(result, state="verified", request=request)


def replay_requests(project_id: str, bindings: list[dict], *, event=None) -> list[dict]:
    """Prepare internal run_update requests from trusted workflow bindings.

    A Board event narrows the check to one ticket. Omitting it reconciles a
    bounded batch of configured targets, including those with no delivery.
    Returned requests belong to the workflow and may contain private bytes.
    """
    project_id = _validate_project_id(project_id)
    if len(bindings) > 32:
        raise ValueError("Reconcile up to 32 guide bindings at a time.")
    from lens.plugin.data import open_relational_handle

    handle = open_relational_handle(
        owner_plugin="core",
        slug="ui-cache",
        tables=("board_meta",),
        durability="product",
        storage_class="durable",
        retention="keep",
        path_override=scaffold_cache.UI_CACHE_DB_PATH,
    )
    results = []
    with closing(handle.open(mode="ro", isolation_level="")) as conn:
        conn.execute("BEGIN")
        wake = _wake(conn, project_id, event) if event is not None else None
        if event is not None and not wake:
            return []
        for binding in bindings:
            if wake and wake[1] != binding["ticket_id"]:
                continue
            event_id = wake[0] if wake else None
            try:
                row = _resolve(conn, project_id, binding, event_id)
            except (KeyError, ValueError, _GitFailed, RepoBranchesError, OSError) as error:
                state = "missing_evidence" if isinstance(error, KeyError) else "unverified"
                row = dict(ticket_id=binding["ticket_id"], repository_id=binding["repository_id"],
                           commit=binding.get("commit"), event_id=event_id, request=None,
                           state=error.code if isinstance(error, GuideUpdateRefused) else state)
            results.append(row)
    return results
