import os
import importlib
import tempfile
import unittest
from pathlib import Path


class ProjectDataSchemaTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
