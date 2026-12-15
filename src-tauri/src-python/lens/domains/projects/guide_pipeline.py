"""Internal post-merge job. The runtime owns scheduling and retry policy."""
from __future__ import annotations

from contextlib import closing, contextmanager
import json
import os

from lens.domains.projects import docs, nerve_history as nh
from lens.domains.projects._helpers import _project_internal_workspace_dir, _validate_project_id
from lens.domains.projects.coverage_sources import _Repository, _repositories, verify_source
from lens.domains.projects.guide_updates import GuideUpdateRefused, _require, _sha, plan_update, read_artifact
from lens.domains.projects.page_coverage import _STEPS as COVERAGE_STEPS, _project, record_assessment
from lens.stores.additive_schema import schema_is_current
from lens.schemas.projects import ProjectDocWriteArgs
from lens.stores import scaffold_cache
from lens.stores.additive_schema import apply_missing_in_transaction

_STEPS = (
    ("table", "project_guide_runs", """
        CREATE TABLE IF NOT EXISTS project_guide_runs (
            seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, operation_id TEXT NOT NULL,
            request_sha TEXT NOT NULL, repository_id TEXT NOT NULL, revision TEXT NOT NULL,
            state TEXT NOT NULL, report TEXT NOT NULL, UNIQUE(project_id, operation_id))"""),
    ("table", "project_guide_pauses", """
        CREATE TABLE IF NOT EXISTS project_guide_pauses (project_id TEXT PRIMARY KEY)"""),
)
_DONE = ("published", "unchanged", "exempt")


@contextmanager
def _ledger(project):
    with closing(scaffold_cache._connect_ui_cache_db()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        _project(conn, project)
        apply_missing_in_transaction(conn, _STEPS)
        yield conn


def pause_generation(project_id: str, paused: bool):
    with docs._PAGE_WRITE_LOCK, _ledger(_validate_project_id(project_id)) as conn:
        if paused:
            conn.execute("INSERT OR IGNORE INTO project_guide_pauses VALUES (?)", (project_id,))
        else:
            conn.execute("DELETE FROM project_guide_pauses WHERE project_id=?", (project_id,))


def outstanding_runs(project_id: str):
    with _ledger(_validate_project_id(project_id)) as conn:
        rows = conn.execute(
            """SELECT operation_id, report FROM project_guide_runs WHERE project_id=?
               AND state NOT IN ('published','unchanged','exempt','preview')
               ORDER BY seq DESC LIMIT 100""", (project_id,))
        return [dict(json.loads(report), operation_id=key) for key, report in rows]


def _current(project, slug):
    _require(slug == docs._slugify_project_doc_slug(slug) and slug != "index", "Invalid guide name.")
    home = _project_internal_workspace_dir(project)
    path = f"docs/{slug}.md"
    runner = nh.GitRunner(home)
    history = nh.history(home, path, runner=runner, limit=1)
    _require(history.state == "ok" and not history.pending, "Resolve page history first.", "conflict")
    _, digest = nh.classify_revision(home, path)
    if not digest:
        _require(not history.entries and not os.path.lexists(home / path),
                 "Guide is unavailable or was removed.", "conflict")
        return None, None, None
    _require(history.entries, "Missing page revision.", "conflict")
    revision = history.entries[0].commit
    text = nh.diff(home, path, revision, runner=runner).content
    _require(text is not None and _sha(text.encode()) == digest, "Guide has local edits.", "conflict")
    return digest, revision, text


def _order(conn, request, repo, specs):
    slugs = {s["slug"] for s in specs}
    if not slugs:
        return
    rows = conn.execute(
        """SELECT repository_id, revision, g.value FROM project_guide_runs,
           json_each(project_guide_runs.report,'$.guides') g
           WHERE project_id=? AND operation_id<>? AND state IN ('published','unchanged','publishing')
           ORDER BY seq DESC""", (request["project_id"], request["operation_id"]))
    for rid, prior, entry in rows:
        slug = json.loads(entry)["slug"]
        if slug not in slugs:
            continue
        _require(rid == request["repository_id"] and repo.git.run(
            repo.root, "--no-replace-objects", "merge-base", "--is-ancestor",
            prior, request["commit"], ok=(0, 1))[0] == 0, "A later merge owns this guide.", "conflict")
        slugs.remove(slug)
        if not slugs:
            return


def _prepare(spec, proof, repo, request, saved, policy):
    slug, commit = spec["slug"], request["commit"]
    artifacts = []
    for a in spec["artifacts"]:
        if a["role"] == "design":
            artifacts.append(a)
            continue
        actual = read_artifact(repo, commit=commit, path=a["ref"], role=a["role"], excerpt=a["excerpt"])
        _require(a["sha256"] == actual["sha256"] and
                 all(a[k] == actual[k] for k in ("blob", "commit", "raw") if k in a),
                 "The cited file changed.")
        artifacts.append(actual)
    digest, revision, text = _current(request["project_id"], slug)
    resuming = saved and digest == saved["sha256"]
    _require(resuming or digest == spec["base_sha256"], "The guide has changed.", "conflict")
    plan = plan_update(commit=commit, proof=proof, audience=spec["audience"], slug=slug,
                       title=spec["title"], policy=policy, artifacts=artifacts, base=text,
                       block_id=spec.get("block_id", "main"), proposal=spec.get("proposal"),
                       verification_ref=spec.get("verification_ref"),
                       expected_block_sha256=(saved["block"]["sha256"] if resuming else
                                              spec.get("expected_block_sha256")))
    if saved:
        _require(plan["sha256"] == saved["sha256"], "The planned update changed.", "conflict")
    return plan, revision


def _receipt(plan, spec, revision, changed):
    return dict(kind="docs", audience=plan["audience"], slug=plan["slug"], state="verified",
                sha256=plan["sha256"], commit=revision, blocks=[plan["block"]], changed=changed,
                agent=spec.get("agent"), verification_ref=plan["verification_ref"])


def _digest(value):
    return _sha(json.dumps(value, sort_keys=True, default=lambda raw: _sha(raw)).encode())


def run_update(*, project_id, repository_id, ticket_id, commit, release, feature,
               guides, operation_id, policy="preview", exemption_reason=None, previous_id=None,
               app_handle=None):
    """Trusted workflow only. Never take verification receipts or policy from a bus payload."""
    project_id = _validate_project_id(project_id)
    args = dict(project_id=project_id, repository_id=repository_id, ticket_id=ticket_id, commit=commit,
                release=release, feature=feature, operation_id=operation_id, previous_id=previous_id,
                exemption_reason=exemption_reason)
    fingerprint = _digest([args, guides, policy])
    key = (project_id, operation_id)
    if not operation_id.strip() or len(operation_id) > 128 or policy not in ("preview", "generated", "collaborative"):
        raise ValueError("Invalid guide operation.")
    if not ((not guides and exemption_reason and exemption_reason.strip() and len(exemption_reason) <= 500)
            or (exemption_reason is None and 1 <= len(guides) <= 32 and len({g["slug"] for g in guides}) == len(guides))):
        raise ValueError("Choose distinct guides or give an exemption reason.")
    report = dict(commit=commit, release=release, feature=feature, ticket_id=ticket_id, guides=[])

    def save(state, reason=None):
        report.update(state=state, reason=reason)
        with _ledger(project_id) as conn:
            conn.execute("""UPDATE project_guide_runs SET state=?,report=?
                            WHERE project_id=? AND operation_id=? AND request_sha=?""",
                         (state, json.dumps(report), *key, fingerprint))
        return dict(report)

    with docs._PAGE_WRITE_LOCK:
        with _ledger(project_id) as conn:
            prior = conn.execute("""SELECT request_sha, state, report FROM project_guide_runs
                                  WHERE project_id=? AND operation_id=?""", key).fetchone()
            if prior:
                if prior[0] != fingerprint:
                    raise ValueError("Operation changed on retry.")
                if prior[1] in _DONE:
                    return json.loads(prior[2])
                report = json.loads(prior[2])
                if report.get("receipts") and schema_is_current(conn, COVERAGE_STEPS) and conn.execute(
                    "SELECT 1 FROM project_page_coverage WHERE project_id=? AND operation_id=?", key
                ).fetchone():
                    # A crash after the coverage commit needs only an idempotency check.
                    record_assessment(**args, guides=report["receipts"])
                    state = "published" if any(g["changed"] for g in report["receipts"]) else "unchanged"
                    report.update(state=state, reason=None)
                    conn.execute("UPDATE project_guide_runs SET state=?, report=? WHERE project_id=? AND operation_id=?",
                                 (state, json.dumps(report), *key))
                    return report
            else:
                if schema_is_current(conn, COVERAGE_STEPS) and conn.execute(
                    "SELECT 1 FROM project_page_coverage WHERE project_id=? AND operation_id=?", key
                ).fetchone():
                    raise ValueError("An assessment already uses this operation.")
                conn.execute("""INSERT INTO project_guide_runs
                             (project_id,operation_id,request_sha,repository_id,revision,state,report)
                             VALUES (?,?,?,?,?,'preparing',?)""",
                             (*key, fingerprint, repository_id, commit, json.dumps(report)))
            paused = conn.execute("SELECT 1 FROM project_guide_pauses WHERE project_id=?", (project_id,)).fetchone()
        if paused and policy == "generated":
            return save("paused", "Generation is paused.")
        try:
            with closing(scaffold_cache._connect_ui_cache_db()) as conn:
                try:
                    proof = verify_source(conn, project_id=project_id, ticket_id=ticket_id,
                                          repository_id=repository_id, commit=commit)
                except ValueError:
                    return save("missing_evidence", "Cannot verify the Board merge on main.")
                repo = _Repository(_repositories(conn, project_id, repository_id)[repository_id])
                _order(conn, args, repo, guides)
            if exemption_reason:
                if policy != "generated":
                    return save("preview", exemption_reason)
                record_assessment(**args, guides=[])
                return save("exempt", exemption_reason)
            saved = {g["slug"]: g for g in report["guides"]} if report.get("prepared") else {}
            plans = [_prepare(g, proof, repo, args, saved.get(g["slug"]), policy) for g in guides]
            report["guides"] = [
                dict(slug=p["slug"], sha256=p["sha256"], block=p["block"], sources=p["sources"],
                     changed=saved[p["slug"]]["changed"] if saved else p["state"] == "ready",
                     verification_ref=p["verification_ref"]) for p, _ in plans]
            if policy != "generated" or any(p["state"] == "pending_review" for p, _ in plans):
                state = "pending_review" if policy == "collaborative" or any(
                    p["state"] == "pending_review" for p, _ in plans) else "preview"
                return dict(save(state), plans=[p for p, _ in plans])
            receipts = []
            for spec, (p, revision), info in zip(guides, plans, report["guides"]):
                _require(p["state"] in ("ready", "unchanged") and spec.get("agent") and p["verified"],
                         "Missing publication verification.")
                receipts.append(_receipt(p, spec, revision or commit, info["changed"]))
            record_assessment(**args, guides=receipts, preflight=True)
            report["prepared"] = True
            save("publishing")
            for spec, (p, _), receipt in zip(guides, plans, receipts):
                if p["state"] == "ready":
                    docs._write_document(ProjectDocWriteArgs(
                        project_id=project_id, kind="docs", slug=p["slug"], content=p["content"],
                        author=spec["agent"], expected_sha256=p["base_sha256"],
                        create_only=p["base_sha256"] is None), app_handle)
                digest, revision, _ = _current(project_id, p["slug"])
                _require(revision and digest == p["sha256"], "Awaiting the saved guide revision.", "conflict")
                receipt["commit"] = revision
            report["receipts"] = receipts
            save("publishing")
            record_assessment(**args, guides=receipts)
            return save("published" if any(r["changed"] for r in receipts) else "unchanged")
        except GuideUpdateRefused as exc:
            return save(exc.code, str(exc))
        except docs.ProjectPageRefused:
            return save("conflict", "A guide changed during publication.")
        except ValueError:
            return save("failed_verification", "Check the release, assessment and evidence.")


def process_guide_event(project_id: str, bindings: list[dict], *, event=None, app_handle=None):
    """Workflow entry. Omit the event on restart to reconcile the same trusted targets."""
    from lens.domains.projects.guide_replay import replay_requests

    results = []
    for item in replay_requests(project_id, bindings, event=event):
        request = item.pop("request")
        if request is not None:
            result = run_update(**request, app_handle=app_handle)
            item.update(result, operation_id=request["operation_id"])
        results.append(item)
    return results
