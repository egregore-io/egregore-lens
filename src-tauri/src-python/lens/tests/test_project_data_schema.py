import os
import asyncio
import importlib
import json
import tempfile
import unittest
from pathlib import Path


class ProjectDataSchemaTests(unittest.TestCase):
    def _configure_project_modules(self, tmp: str):
        scaffold_cache = importlib.import_module("lens.scaffold_cache")
        sessions = importlib.import_module("lens.bridge_parts.sessions")
        schemas = importlib.import_module("lens.schemas")
        session_manifest = importlib.import_module("lens.session_manifest")
        ui_cache = importlib.import_module("lens.ui_cache")

        scaffold_cache.LENS_DATA_HOME = Path(tmp)
        scaffold_cache.CACHE_ROOT = Path(tmp) / "cache"
        scaffold_cache.UI_CACHE_DB_PATH = scaffold_cache.CACHE_ROOT / "ui-cache.sqlite3"
        sessions.LENS_DATA_HOME = Path(tmp)
        sessions.SESSIONS_ROOT = Path(tmp) / "sessions"
        sessions._connect_ui_cache_db = scaffold_cache._connect_ui_cache_db
        sessions._validate_cache_session_id = scaffold_cache._validate_cache_session_id
        sessions.ensure_manifest = session_manifest.ensure_manifest
        sessions.SESSION_UI_CACHE = ui_cache.SessionUiCache(scaffold_cache.UI_CACHE_DB_PATH)
        sessions.install_frontend_log_handler = lambda _app_handle: None
        sessions._emit_change = lambda *_args, **_kwargs: None
        sessions._current_session_id = None
        sessions._runtime_registry = {}
        sessions._new_chat_profile_bundle = lambda: (
            "default",
            {
                "id": "default",
                "name": "Default",
                "provider": "test",
                "instructions": "Base chat profile.",
                "scaffolds": [],
                "scaffold_configs": {},
                "agent_settings": {},
            },
        )

        def write_profile_snapshot(session_id: str, profile_id: str, bundle: dict) -> None:
            session_dir = sessions.SESSIONS_ROOT / session_id
            meta = sessions._read_session_meta(session_dir) or {}
            snapshot = dict(bundle)
            snapshot["id"] = profile_id
            meta["profile_id"] = profile_id
            meta["profile_snapshot"] = snapshot
            meta["profile_name"] = snapshot.get("name", "")
            meta["provider"] = snapshot.get("provider", "")
            meta["scaffolds"] = list(snapshot.get("scaffolds") or [])
            meta["instructions"] = snapshot.get("instructions", "")
            meta["call_mode"] = snapshot.get("call_mode", "call")
            (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))

        sessions._write_session_profile_snapshot = write_profile_snapshot
        for name in (
            "Project",
            "ProjectDetail",
            "ProjectTrustPolicy",
            "ProjectDoc",
            "ProjectDocReadArgs",
            "ProjectDocWriteArgs",
            "ProjectDocSummary",
            "ProjectDocsListArgs",
            "ProjectDocsListResult",
            "ProjectDocIndexResult",
            "ProjectDocPromoteArgs",
            "ProjectDashboardLayoutResult",
            "ProjectWorkspaceArgs",
            "ProjectWorkspaceResult",
            "ProjectGitChange",
            "ProjectGitChangesArgs",
            "ProjectGitChangesResult",
            "ProjectPlanComment",
            "ProjectPlanCommentAddArgs",
            "ProjectPlanCommentAuthor",
            "ProjectPlanCommentReply",
            "ProjectPlanCommentReplyArgs",
            "ProjectPlanCommentResolveArgs",
            "ProjectPlanCommentsGetArgs",
            "ProjectPlanCommentsResult",
            "ProjectResource",
            "ProjectResourceRelation",
            "ProjectRuntimeLink",
            "ProjectWorkLink",
            "ProjectStatusDigestArgs",
            "ProjectStatusDigestResult",
            "ProjectConciergeSessionArgs",
            "SessionMeta",
        ):
            setattr(sessions, name, getattr(schemas, name))
        return scaffold_cache, sessions

    def test_project_git_status_and_numstat_parsers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)

            statuses = sessions._parse_project_git_status_z(
                " M src/app.ts\0?? docs/new.md\0R  src/renamed.ts\0src/old.ts\0",
            )
            counts = sessions._parse_project_git_numstat(
                "2\t1\tsrc/app.ts\n-\t-\tassets/logo.png\n",
            )

            self.assertEqual(statuses["src/app.ts"], "M")
            self.assertEqual(statuses["docs/new.md"], "?")
            self.assertEqual(statuses["src/renamed.ts"], "R")
            self.assertNotIn("src/old.ts", statuses)
            self.assertEqual(counts["src/app.ts"], (2, 1, False))
            self.assertEqual(counts["assets/logo.png"], (0, 0, True))

    def test_code_comments_persist_with_diff_anchor_and_pending_session_notice(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            anchor = json.dumps({
                "file": "src/app.ts",
                "line": 12,
                "quote": "+const ok = true;",
                "side": "new",
            })
            added = asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="code",
                        slug="code-src-app",
                        quote="+const ok = true;",
                        quote_offset=12,
                        anchor=anchor,
                        body="Can we cover this branch?",
                        session_id="session-1",
                    ),
                    None,
                )
            )

            self.assertEqual(added.kind, "code")
            self.assertEqual(added.open_count, 1)
            self.assertTrue(Path(added.path).exists())
            self.assertIn("code-comments", added.path)
            self.assertEqual(json.loads(added.comments[0].anchor)["file"], "src/app.ts")

            pending = sessions._read_project_plan_comment_notifications(project["id"])
            self.assertEqual(pending[0]["kind"], "code")
            self.assertIn("New code comment", pending[0]["message"])

    def test_plan_comments_lifecycle_persists_threads(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            author = schemas.ProjectPlanCommentAuthor(type="user", id="owner")
            added = asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="dashboard-plan",
                        quote="Widget host",
                        quote_offset=12,
                        anchor="paragraph-2",
                        body="Please clarify persistence.",
                        author=author,
                        round=2,
                    ),
                    None,
                )
            )

            self.assertEqual(added.open_count, 1)
            self.assertEqual(added.round, 2)
            comment = added.comments[0]
            self.assertEqual(comment.quote, "Widget host")
            self.assertEqual(comment.author.id, "owner")
            self.assertTrue(Path(added.path).exists())

            replied = asyncio.run(
                sessions.plan_comments_reply(
                    schemas.ProjectPlanCommentReplyArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="dashboard-plan",
                        comment_id=comment.id,
                        body="Updated in round 3.",
                        author=schemas.ProjectPlanCommentAuthor(type="agent", id="builder"),
                        round=3,
                    ),
                    None,
                )
            )
            self.assertEqual(replied.comments[0].replies[0].body, "Updated in round 3.")
            self.assertEqual(replied.comments[0].replies[0].round, 3)

            resolved = asyncio.run(
                sessions.plan_comments_resolve(
                    schemas.ProjectPlanCommentResolveArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="dashboard-plan",
                        comment_id=comment.id,
                        round=3,
                    ),
                    None,
                )
            )
            self.assertEqual(resolved.open_count, 0)
            self.assertTrue(resolved.comments[0].resolved)
            self.assertEqual(resolved.comments[0].resolved_round, 3)

            readback = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="dashboard-plan",
                    ),
                    None,
                )
            )
            self.assertEqual(readback.comments[0].replies[0].author.id, "builder")

    def test_plan_comments_tolerate_malformed_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            path = sessions._project_plan_comments_path(
                project["id"],
                "plans",
                "malformed-plan",
            )
            path.write_text("{not json", encoding="utf-8")

            empty = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="malformed-plan",
                    ),
                    None,
                )
            )
            self.assertEqual(empty.comments, [])
            self.assertEqual(empty.open_count, 0)

            added = asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="malformed-plan",
                        body="Fresh thread",
                    ),
                    None,
                )
            )
            self.assertEqual(added.open_count, 1)
            decoded = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(decoded["schema"], "lens.project_doc_comments.v1")

    def test_plan_docs_project_open_comment_count_in_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="counted-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "---",
                            "# Counted Plan",
                            "",
                            "Persist dashboard layout",
                        ]),
                    ),
                    None,
                )
            )
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="counted-plan",
                        quote="Persist dashboard layout",
                        quote_offset=0,
                        body="Count this.",
                    ),
                    None,
                )
            )

            listed = asyncio.run(
                sessions.project_docs_list(
                    schemas.ProjectDocsListArgs(
                        project_id=project["id"],
                        kind="plans",
                    ),
                    None,
                )
            )
            counted = next(doc for doc in listed.docs if doc.slug == "counted-plan")
            self.assertEqual(counted.metadata["open_comments"], 1)

    def test_plan_comments_reanchor_when_quote_moves_on_doc_write(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            quote = "Persist dashboard layout"
            added = asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="reanchor-plan",
                        quote=quote,
                        quote_offset=0,
                        body="Anchor this.",
                    ),
                    None,
                )
            )
            next_content = f"# Plan\n\nIntro text.\n\n{quote}\n"
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="reanchor-plan",
                        content=next_content,
                    ),
                    None,
                )
            )
            readback = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="reanchor-plan",
                    ),
                    None,
                )
            )

            self.assertEqual(readback.comments[0].id, added.comments[0].id)
            self.assertEqual(readback.comments[0].quote_offset, next_content.index(quote))
            self.assertFalse(readback.comments[0].drifted)

    def test_plan_comments_reanchor_with_normalized_whitespace(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            quote = "Persist dashboard layout"
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="whitespace-plan",
                        quote=quote,
                        quote_offset=0,
                        body="Anchor this.",
                    ),
                    None,
                )
            )
            next_content = "# Plan\n\nPersist\n  dashboard   layout\n"
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="whitespace-plan",
                        content=next_content,
                    ),
                    None,
                )
            )
            readback = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="whitespace-plan",
                    ),
                    None,
                )
            )

            self.assertEqual(readback.comments[0].quote_offset, next_content.index("Persist"))
            self.assertFalse(readback.comments[0].drifted)

    def test_plan_comments_mark_drifted_when_quote_changes_or_disappears(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            quote = "Persist dashboard layout"
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="drift-plan",
                        quote=quote,
                        quote_offset=0,
                        body="Anchor this.",
                    ),
                    None,
                )
            )
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="drift-plan",
                        content="# Plan\n\nPersist the widget layout instead.\n",
                    ),
                    None,
                )
            )
            edited = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="drift-plan",
                    ),
                    None,
                )
            )
            self.assertTrue(edited.comments[0].drifted)
            self.assertEqual(edited.comments[0].drifted_on_round, edited.round)

            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="drift-plan",
                        content="# Plan\n\nNothing related remains.\n",
                    ),
                    None,
                )
            )
            deleted = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="drift-plan",
                    ),
                    None,
                )
            )
            self.assertTrue(deleted.comments[0].drifted)

    def test_plan_comments_owner_doc_write_advances_review_round(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            quote = "Persist dashboard layout"
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="owner-round-plan",
                        quote=quote,
                        quote_offset=0,
                        body="Please revise this.",
                    ),
                    None,
                )
            )

            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="owner-round-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "owner: builder",
                            "---",
                            "# Plan",
                            "",
                            quote,
                        ]),
                        profile_id="profile:builder",
                    ),
                    None,
                )
            )
            readback = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="owner-round-plan",
                    ),
                    None,
                )
            )

            self.assertEqual(readback.round, 2)
            self.assertEqual(readback.comments[0].round, 1)
            self.assertFalse(readback.comments[0].drifted)

    def test_plan_comments_non_owner_doc_write_does_not_advance_review_round(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            quote = "Persist dashboard layout"
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="non-owner-round-plan",
                        quote=quote,
                        quote_offset=0,
                        body="Please revise this.",
                    ),
                    None,
                )
            )

            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="non-owner-round-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "owner: builder",
                            "---",
                            "# Plan",
                            "",
                            quote,
                        ]),
                        profile_id="reviewer",
                    ),
                    None,
                )
            )
            readback = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="non-owner-round-plan",
                    ),
                    None,
                )
            )

            self.assertEqual(readback.round, 1)
            self.assertFalse(readback.comments[0].drifted)

    def test_project_doc_write_blocks_draft_plan_promotion_with_open_comments(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Lens Workbench")
            draft_content = "\n".join([
                "---",
                "status: draft",
                "---",
                "# Plan",
                "",
                "Persist dashboard layout",
            ])
            active_content = draft_content.replace("status: draft", "status: active")
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-promotion-plan",
                        content=draft_content,
                    ),
                    None,
                )
            )
            added = asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-promotion-plan",
                        quote="Persist dashboard layout",
                        quote_offset=0,
                        body="Resolve this first.",
                    ),
                    None,
                )
            )

            with self.assertRaisesRegex(RuntimeError, "open comment"):
                asyncio.run(
                    sessions.project_doc_write(
                        schemas.ProjectDocWriteArgs(
                            project_id=project["id"],
                            kind="plans",
                            slug="blocked-promotion-plan",
                            content=active_content,
                        ),
                        None,
                    )
                )
            readback = asyncio.run(
                sessions.project_doc_read(
                    schemas.ProjectDocReadArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-promotion-plan",
                    ),
                    None,
                )
            )
            self.assertIn("status: draft", readback.content)

            asyncio.run(
                sessions.plan_comments_resolve(
                    schemas.ProjectPlanCommentResolveArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-promotion-plan",
                        comment_id=added.comments[0].id,
                    ),
                    None,
                )
            )
            promoted = asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-promotion-plan",
                        content=active_content,
                    ),
                    None,
                )
            )
            self.assertEqual(promoted.status, "active")

    def test_plan_comment_create_notifies_live_owner_session(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            class FakeSession:
                def __init__(self) -> None:
                    self.notifications: list[tuple[str, dict]] = []

                def notify(self, message: str, **kwargs) -> None:
                    self.notifications.append((message, kwargs))

            class FakeRuntime:
                def __init__(self, profile_id: str, session: FakeSession) -> None:
                    self.profile_id = profile_id
                    self.agent = type("Agent", (), {"_session": session})()

            project = sessions._ensure_project("Lens Workbench")
            sessions._set_session_project("session-owner", project["id"], "Owner")
            owner_session = FakeSession()
            sessions._runtime_registry = {
                "session-owner": FakeRuntime("builder", owner_session),
            }
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="routed-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "owner: builder",
                            "---",
                            "# Routed Plan",
                            "",
                            "Persist dashboard layout",
                        ]),
                    ),
                    None,
                )
            )

            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="routed-plan",
                        quote="Persist dashboard layout",
                        quote_offset=0,
                        body="Please revise.",
                    ),
                    None,
                )
            )

            self.assertEqual(len(owner_session.notifications), 1)
            message, kwargs = owner_session.notifications[0]
            self.assertIn("routed-plan", message)
            self.assertEqual(kwargs["source"], "plan_comments")
            self.assertEqual(kwargs["level"], "info")

    def test_plan_comment_pending_notification_flushes_when_owner_session_links_project(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            class FakeSession:
                def __init__(self) -> None:
                    self.notifications: list[tuple[str, dict]] = []

                def notify(self, message: str, **kwargs) -> None:
                    self.notifications.append((message, kwargs))

            class FakeRuntime:
                def __init__(self, profile_id: str, session: FakeSession) -> None:
                    self.profile_id = profile_id
                    self.agent = type("Agent", (), {"_session": session})()

            project = sessions._ensure_project("Lens Workbench")
            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="pending-routed-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "owner: builder",
                            "---",
                            "# Pending Routed Plan",
                            "",
                            "Persist dashboard layout",
                        ]),
                    ),
                    None,
                )
            )
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="pending-routed-plan",
                        quote="Persist dashboard layout",
                        quote_offset=0,
                        body="Please revise later.",
                    ),
                    None,
                )
            )
            pending_path = sessions._project_plan_comment_notifications_path(project["id"])
            self.assertTrue(pending_path.exists())

            owner_session = FakeSession()
            sessions._runtime_registry = {
                "session-owner": FakeRuntime("builder", owner_session),
            }
            sessions._set_session_project("session-owner", project["id"], "Owner")

            self.assertEqual(len(owner_session.notifications), 1)
            self.assertIn("pending-routed-plan", owner_session.notifications[0][0])
            self.assertFalse(pending_path.exists())

    def test_project_tables_and_columns_are_created(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache = importlib.import_module("lens.scaffold_cache")

            scaffold_cache.LENS_DATA_HOME = Path(tmp)
            scaffold_cache.CACHE_ROOT = Path(tmp) / "cache"
            scaffold_cache.UI_CACHE_DB_PATH = scaffold_cache.CACHE_ROOT / "ui-cache.sqlite3"

            with scaffold_cache._connect_ui_cache_db() as conn:
                project_columns = {
                    row[1] for row in conn.execute("PRAGMA table_info(projects)")
                }
                self.assertTrue(
                    {
                        "description",
                        "status",
                        "purpose",
                        "instructions",
                        "default_profile_id",
                        "default_scaffold_profile_id",
                        "trust_policy_json",
                        "metadata_json",
                    }.issubset(project_columns)
                )
                for table in (
                    "project_resources",
                    "project_resource_relations",
                    "project_runtime_links",
                    "project_work_links",
                    "action_items",
                ):
                    exists = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                        (table,),
                    ).fetchone()
                    self.assertIsNotNone(exists)

    def test_project_schema_models_default_to_conservative_policy(self) -> None:
        from lens.schemas import Project, ProjectDetail, ProjectResource

        project = Project(id="p1", name="Project", created_at=0, updated_at=0)
        self.assertEqual(project.status, "active")
        self.assertEqual(project.trust_policy.default_resource_trust, "ask")
        self.assertFalse(project.trust_policy.allow_cross_resource_file_ops)
        self.assertTrue(project.trust_policy.require_review_for_external_write)

        resource = ProjectResource(
            id="r1",
            project_id="p1",
            kind="repo",
            label="Lens",
            uri="file:///home/me/Projects/egregore-lens",
            created_at=0,
            updated_at=0,
        )
        detail = ProjectDetail(project=project, resources=[resource])

        self.assertEqual(detail.resources[0].role, "supporting")
        self.assertEqual(detail.resources[0].trust_level, "ask")

    def test_project_creation_gets_internal_workspace_resource(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache = importlib.import_module("lens.scaffold_cache")
            sessions = importlib.import_module("lens.bridge_parts.sessions")

            scaffold_cache.LENS_DATA_HOME = Path(tmp)
            scaffold_cache.CACHE_ROOT = Path(tmp) / "cache"
            scaffold_cache.UI_CACHE_DB_PATH = scaffold_cache.CACHE_ROOT / "ui-cache.sqlite3"
            sessions.LENS_DATA_HOME = Path(tmp)
            sessions._connect_ui_cache_db = scaffold_cache._connect_ui_cache_db

            project = sessions._ensure_project("Egregore Lens")
            sessions._ensure_project_internal_workspace(project["id"], project["name"])

            project_home = Path(tmp) / "projects" / project["id"]
            self.assertTrue(project_home.is_dir())
            self.assertTrue((project_home / "artifacts").is_dir())
            self.assertTrue((project_home / "notes").is_dir())
            self.assertTrue((project_home / "inbox").is_dir())
            self.assertTrue((project_home / "plans").is_dir())
            self.assertTrue((project_home / "reports").is_dir())
            self.assertTrue((project_home / "docs").is_dir())
            self.assertTrue((project_home / "ui").is_dir())
            self.assertTrue((project_home / "scripts").is_dir())
            self.assertTrue((project_home / "logs").is_dir())

            with scaffold_cache._connect_ui_cache_db() as conn:
                row = conn.execute(
                    """
                    SELECT kind, label, uri, path, role, trust_level, metadata_json
                    FROM project_resources
                    WHERE project_id = ?
                    """,
                    (project["id"],),
                ).fetchone()

            self.assertIsNotNone(row)
            kind, label, uri, path, role, trust_level, metadata_json = row
            self.assertEqual(kind, "folder")
            self.assertEqual(label, "Egregore Lens home")
            self.assertEqual(uri, project_home.resolve(strict=False).as_uri())
            self.assertEqual(path, str(project_home.resolve(strict=False)))
            self.assertEqual(role, "internal")
            self.assertEqual(trust_level, "trusted")
            self.assertIn('"lens_internal":true', metadata_json)
            self.assertIn('"plans"', metadata_json)
            self.assertIn('"ui"', metadata_json)

    def test_project_dashboard_layout_persists_in_project_ui_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            self._configure_project_modules(tmp)
            sessions = importlib.import_module("lens.bridge_parts.sessions")
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Egregore Lens")
            content = {
                "schema": "lens.projects.dashboard-layout.v1",
                "layout": [
                    {"widgetId": "actions", "span": "full", "height": 260},
                    {"widgetId": "sessions", "span": "half"},
                ],
            }

            written = sessions.project_dashboard_layout_write(
                schemas.ProjectDashboardLayoutWriteArgs(
                    project_id=project["id"],
                    content=content,
                ),
                None,
            )
            import asyncio

            written = asyncio.run(written)
            project_home = Path(tmp) / "projects" / project["id"]
            layout_path = project_home / "ui" / "dashboard.json"
            self.assertEqual(Path(written.path), layout_path)
            self.assertTrue(layout_path.exists())
            self.assertEqual(written.content["layout"][0]["span"], "full")
            self.assertEqual(written.content["project_id"], project["id"])

            read = asyncio.run(
                sessions.project_dashboard_layout_read(
                    schemas.ProjectDashboardLayoutArgs(project_id=project["id"]),
                    None,
                )
            )
            self.assertEqual(read.content["layout"][1]["widgetId"], "sessions")

    def test_open_project_workspace_reveals_nerve_center_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            self._configure_project_modules(tmp)
            sessions = importlib.import_module("lens.bridge_parts.sessions")
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Egregore Lens")
            opened: list[list[str]] = []
            original_popen = sessions.subprocess.Popen
            sessions.subprocess.Popen = lambda argv, **_kwargs: opened.append(argv)
            try:
                result = asyncio.run(
                    sessions.open_project_workspace(
                        schemas.ProjectWorkspaceArgs(project_id=project["id"]),
                        None,
                    )
                )
            finally:
                sessions.subprocess.Popen = original_popen

            project_home = Path(tmp) / "projects" / project["id"]
            self.assertEqual(Path(result.path), project_home.resolve(strict=False))
            self.assertTrue(project_home.is_dir())
            self.assertEqual(len(opened), 1)
            self.assertEqual(Path(opened[0][-1]), project_home)

    def test_project_status_digest_counts_runtime_state_without_concierge(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Egregore Lens")
            for session_id, title, terminal_state, running in (
                ("worker-running", "Worker", {}, True),
                (
                    "project-concierge",
                    "Concierge",
                    {"kind": "concierge", "role": "concierge"},
                    True,
                ),
            ):
                session_dir = sessions.SESSIONS_ROOT / session_id
                session_dir.mkdir(parents=True, exist_ok=True)
                (session_dir / "meta.json").write_text(
                    json.dumps(
                        {
                            "title": title,
                            "provider": "test",
                            "scaffolds": [],
                            "created_at": 1,
                            "updated_at": 2,
                            "mcp_runtime": {
                                "status": "running" if running else "idle",
                            },
                            "terminal_chat_state": terminal_state,
                        }
                    ),
                    encoding="utf-8",
                )
                sessions._set_session_project(session_id, project["id"], title)

            item = {
                "id": "action-1",
                "title": "Review plan",
                "status": "in_progress",
                "priority": "high",
                "metadata": {"waiting_on": "user"},
            }
            with scaffold_cache._connect_ui_cache_db() as conn:
                conn.execute(
                    """
                    INSERT INTO action_items (
                        id, title, description, status, priority, item_json,
                        project_id, created_at, updated_at
                    )
                    VALUES (?, ?, '', ?, ?, ?, ?, 1, 2)
                    """,
                    (
                        item["id"],
                        item["title"],
                        item["status"],
                        item["priority"],
                        json.dumps(item),
                        project["id"],
                    ),
                )

            asyncio.run(
                sessions.project_doc_write(
                    schemas.ProjectDocWriteArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="digest-plan",
                        content="\n".join([
                            "---",
                            "status: draft",
                            "---",
                            "# Digest Plan",
                            "",
                            "Review this plan.",
                        ]),
                    ),
                    None,
                )
            )
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="digest-plan",
                        body="Needs a decision.",
                    ),
                    None,
                )
            )

            digest = asyncio.run(
                sessions.project_status_digest(
                    schemas.ProjectStatusDigestArgs(project_id=project["id"]),
                    None,
                )
            )

            self.assertEqual(digest.running_sessions, 1)
            self.assertEqual(digest.idle_sessions, 0)
            self.assertEqual(digest.open_actions, 1)
            self.assertEqual(digest.in_progress_actions, 1)
            self.assertEqual(digest.waiting_on_user, 1)
            self.assertEqual(digest.draft_plans, 1)
            self.assertEqual(digest.open_plan_comments, 1)
            self.assertNotIn("project-concierge", [row["id"] for row in digest.sessions])

    def test_ensure_project_concierge_session_creates_and_reuses_scoped_session(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            self._configure_project_modules(tmp)
            sessions = importlib.import_module("lens.bridge_parts.sessions")
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Egregore Lens")
            first = asyncio.run(
                sessions.ensure_project_concierge_session(
                    schemas.ProjectConciergeSessionArgs(project_id=project["id"]),
                    None,
                )
            )
            second = asyncio.run(
                sessions.ensure_project_concierge_session(
                    schemas.ProjectConciergeSessionArgs(project_id=project["id"]),
                    None,
                )
            )

            self.assertEqual(second.id, first.id)
            self.assertEqual(first.project_id, project["id"])
            self.assertEqual(first.terminal_chat_kind, "concierge")
            self.assertEqual(first.terminal_chat_role, "concierge")
            self.assertEqual(first.profile_id, f"project-concierge:{project['id']}")

            meta_path = sessions.SESSIONS_ROOT / first.id / "meta.json"
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            snapshot = meta["profile_snapshot"]
            self.assertIn("project_status_digest", snapshot["instructions"])
            self.assertIn("[[wikilinks]]", snapshot["instructions"])
            self.assertIn("file_manager", snapshot["scaffolds"])
            self.assertEqual(
                snapshot["scaffold_configs"]["file_manager"]["working_dir"],
                str(Path(tmp) / "projects" / project["id"]),
            )

    def test_project_doc_indexer_writes_markdown_json_and_links(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            self._configure_project_modules(tmp)
            sessions = importlib.import_module("lens.bridge_parts.sessions")

            project = sessions._ensure_project("Egregore Lens")
            plan_path = sessions._project_doc_path(project["id"], "plans", "Coding Mode")
            plan_path.write_text(
                "\n".join([
                    "---",
                    "status: draft",
                    "importance: critical",
                    "category: workbench",
                    "repo: egregore-lens",
                    "owner: fleet",
                    "---",
                    "# Coding Mode",
                    "",
                    "See [[wiki-panel]] and [[Reports/June Audit]].",
                ]),
                encoding="utf-8",
            )
            sessions._project_doc_path(project["id"], "docs", "wiki-panel").write_text(
                "# Wiki Panel\n",
                encoding="utf-8",
            )

            result = sessions._write_project_doc_indexes(project["id"])
            project_home = Path(tmp) / "projects" / project["id"]
            index_md = (project_home / "plans" / "index.md").read_text(encoding="utf-8")
            index_json = json.loads((project_home / "plans" / ".index.json").read_text(encoding="utf-8"))
            links_json = json.loads((project_home / ".links.json").read_text(encoding="utf-8"))

            self.assertEqual(result.plans[0].slug, "coding-mode")
            self.assertEqual(result.plans[0].status, "draft")
            self.assertEqual(result.plans[0].importance, "critical")
            self.assertIn("[draft] [[coding-mode]] Coding Mode", index_md)
            self.assertEqual(index_json["plans"][0]["title"], "Coding Mode")
            self.assertIn(
                {"from_kind": "plans", "from_slug": "coding-mode", "to_slug": "wiki-panel"},
                links_json["links"],
            )
            self.assertIn(
                {"from_kind": "plans", "from_slug": "coding-mode", "to_slug": "reports-june-audit"},
                links_json["links"],
            )

    def test_project_doc_promote_moves_inbox_doc_to_reports(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            self._configure_project_modules(tmp)
            sessions = importlib.import_module("lens.bridge_parts.sessions")
            schemas = importlib.import_module("lens.schemas")
            import asyncio

            project = sessions._ensure_project("Egregore Lens")
            inbox_path = sessions._project_doc_path(project["id"], "inbox", "June Audit")
            inbox_path.write_text("# June Audit\n\nSee [[Coding Mode]].\n", encoding="utf-8")
            sessions._project_doc_path(project["id"], "reports", "June Audit").write_text(
                "# Existing June Audit\n",
                encoding="utf-8",
            )

            promoted = asyncio.run(
                sessions.project_doc_promote(
                    schemas.ProjectDocPromoteArgs(
                        project_id=project["id"],
                        slug="June Audit",
                    ),
                    None,
                )
            )

            project_home = Path(tmp) / "projects" / project["id"]
            self.assertEqual(promoted.kind, "reports")
            self.assertEqual(promoted.slug, "june-audit-2")
            self.assertFalse(inbox_path.exists())
            self.assertTrue((project_home / "reports" / "june-audit-2.md").exists())
            reports_index = json.loads((project_home / "plans" / ".index.json").read_text(encoding="utf-8"))
            links_json = json.loads((project_home / ".links.json").read_text(encoding="utf-8"))
            self.assertIn("links", reports_index)
            self.assertIn(
                {"from_kind": "reports", "from_slug": "june-audit-2", "to_slug": "coding-mode"},
                links_json["links"],
            )

    def test_reports_include_read_only_impeccable_critiques_from_repo_resources(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")
            import asyncio

            project = sessions._ensure_project("Egregore Lens")
            repo = Path(tmp) / "repo"
            critique_dir = repo / ".impeccable" / "critique"
            critique_dir.mkdir(parents=True)
            critique_path = critique_dir / "2026-06-11T02-53-58Z__src-ui-workbench.md"
            critique_path.write_text(
                "\n".join([
                    "---",
                    "target: base product workbench",
                    "total_score: 24",
                    "p0_count: 0",
                    "p1_count: 3",
                    "timestamp: 2026-06-11T02-53-58Z",
                    "slug: src-ui-workbench",
                    "---",
                    "# Base Product Workbench Critique",
                    "",
                    "See [[runtime-model]].",
                ]),
                encoding="utf-8",
            )
            with scaffold_cache._connect_ui_cache_db() as conn:
                conn.execute(
                    """
                    INSERT INTO project_resources (
                        id,
                        project_id,
                        kind,
                        label,
                        uri,
                        path,
                        role,
                        trust_level,
                        metadata_json,
                        created_at,
                        updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        "repo-1",
                        project["id"],
                        "repo",
                        "Repo",
                        repo.resolve(strict=False).as_uri(),
                        str(repo.resolve(strict=False)),
                        "source",
                        "trusted",
                        "{}",
                        0,
                        0,
                    ),
                )

            reports = asyncio.run(
                sessions.project_docs_list(
                    schemas.ProjectDocsListArgs(
                        project_id=project["id"],
                        kind="reports",
                    ),
                    None,
                )
            )
            critique = next(
                item for item in reports.docs if item.metadata.get("source") == "impeccable"
            )
            self.assertTrue(critique.slug.startswith("impeccable-critique-"))
            self.assertEqual(critique.title, "Base Product Workbench Critique")
            self.assertEqual(critique.status, "critique")
            self.assertEqual(critique.importance, "high")
            self.assertEqual(critique.metadata["total_score"], "24")
            self.assertEqual(critique.path, str(critique_path.resolve(strict=False)))

            read = asyncio.run(
                sessions.project_doc_read(
                    schemas.ProjectDocReadArgs(
                        project_id=project["id"],
                        kind="reports",
                        slug=critique.slug,
                    ),
                    None,
                )
            )
            self.assertEqual(read.path, str(critique_path.resolve(strict=False)))
            self.assertIn("Base Product Workbench Critique", read.body)
            self.assertTrue(critique_path.exists())

    def test_session_project_creates_session_internal_resource(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache, sessions = self._configure_project_modules(tmp)

            project = sessions._ensure_project("Egregore Lens")
            session_dir = sessions.SESSIONS_ROOT / "session-1"
            session_dir.mkdir(parents=True)

            sessions._set_session_project("session-1", project["id"], "Session")

            internal = session_dir / ".internal"
            self.assertTrue((internal / "plans").is_dir())
            self.assertTrue((internal / "reports").is_dir())
            self.assertTrue((internal / "scripts").is_dir())
            self.assertTrue((internal / "logs").is_dir())

            with scaffold_cache._connect_ui_cache_db() as conn:
                row = conn.execute(
                    """
                    SELECT role, trust_level, metadata_json
                    FROM project_resources
                    WHERE project_id = ?
                      AND path = ?
                    """,
                    (project["id"], str(internal.resolve(strict=False))),
                ).fetchone()

            self.assertIsNotNone(row)
            role, trust_level, metadata_json = row
            self.assertEqual(role, "session_internal")
            self.assertEqual(trust_level, "trusted")
            self.assertIn('"session_id":"session-1"', metadata_json)
            self.assertNotIn(
                str(internal.resolve(strict=False)),
                sessions._project_workspace_roots(project["id"]),
            )

    def test_file_manager_write_under_project_docs_reindexes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache, sessions = self._configure_project_modules(tmp)

            project = sessions._ensure_project("Egregore Lens")
            sessions._ensure_project_internal_workspace(project["id"], project["name"])
            session_dir = sessions.SESSIONS_ROOT / "session-1"
            session_dir.mkdir(parents=True)
            sessions._set_session_project("session-1", project["id"], "Session")

            project_home = Path(tmp) / "projects" / project["id"]
            plan_path = project_home / "plans" / "agent-plan.md"
            plan_path.write_text(
                "\n".join([
                    "---",
                    "status: draft",
                    "importance: high",
                    "category: backend",
                    "repo: egregore-lens",
                    "owner: agent:agent-1",
                    "---",
                    "# Agent Plan",
                    "",
                    "References [[wiki-panel]].",
                ]),
                encoding="utf-8",
            )
            schemas = importlib.import_module("lens.schemas")
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="agent-plan",
                        quote="References [[wiki-panel]].",
                        quote_offset=0,
                        body="Check this link.",
                    ),
                    None,
                )
            )

            changed = sessions._maybe_index_project_doc_file_write(
                session_id="session-1",
                raw_path="plans/agent-plan.md",
                operation="write",
                cwd=str(project_home),
                author="agent-1",
                profile_id="profile-1",
            )

            self.assertTrue(changed)
            index_json = json.loads((project_home / "plans" / ".index.json").read_text(encoding="utf-8"))
            links_json = json.loads((project_home / ".links.json").read_text(encoding="utf-8"))
            self.assertEqual(index_json["plans"][0]["slug"], "agent-plan")
            self.assertIn(
                {"from_kind": "plans", "from_slug": "agent-plan", "to_slug": "wiki-panel"},
                links_json["links"],
            )
            comments = asyncio.run(
                sessions.plan_comments_get(
                    schemas.ProjectPlanCommentsGetArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="agent-plan",
                    ),
                    None,
                )
            )
            self.assertEqual(comments.round, 2)
            self.assertEqual(
                comments.comments[0].quote_offset,
                plan_path.read_text(encoding="utf-8").index("References [[wiki-panel]]."),
            )

            ignored = sessions._maybe_index_project_doc_file_write(
                session_id="session-1",
                raw_path=str(project_home / "scripts" / "helper.py"),
                operation="write",
                cwd=str(project_home),
            )
            self.assertFalse(ignored)

    def test_file_manager_write_with_open_comments_refuses_plan_promotion_index(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, sessions = self._configure_project_modules(tmp)
            schemas = importlib.import_module("lens.schemas")

            project = sessions._ensure_project("Egregore Lens")
            sessions._ensure_project_internal_workspace(project["id"], project["name"])
            session_dir = sessions.SESSIONS_ROOT / "session-1"
            session_dir.mkdir(parents=True)
            sessions._set_session_project("session-1", project["id"], "Session")

            project_home = Path(tmp) / "projects" / project["id"]
            plan_path = project_home / "plans" / "blocked-file-plan.md"
            plan_path.write_text(
                "\n".join([
                    "---",
                    "status: active",
                    "---",
                    "# Blocked File Plan",
                    "",
                    "Persist dashboard layout",
                ]),
                encoding="utf-8",
            )
            asyncio.run(
                sessions.plan_comments_add(
                    schemas.ProjectPlanCommentAddArgs(
                        project_id=project["id"],
                        kind="plans",
                        slug="blocked-file-plan",
                        quote="Persist dashboard layout",
                        quote_offset=0,
                        body="Resolve this first.",
                    ),
                    None,
                )
            )

            changed = sessions._maybe_index_project_doc_file_write(
                session_id="session-1",
                raw_path="plans/blocked-file-plan.md",
                operation="write",
                cwd=str(project_home),
            )

            self.assertFalse(changed)
            self.assertFalse((project_home / "plans" / ".index.json").exists())


if __name__ == "__main__":
    unittest.main()
