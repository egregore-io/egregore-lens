from pathlib import Path
import tempfile
import unittest

from lens.commands.workspace import workspace_tree_payload


def child_names(node):
    return {child.name for child in node.children or []}


class WorkspaceTreeCommandTests(unittest.TestCase):
    def test_workspace_tree_payload_roots_at_selected_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = tmp_path / "repo"
            repo.mkdir()
            (repo / "src").mkdir()
            (repo / "src" / "app.ts").write_text(
                "console.log('ok')\n",
                encoding="utf-8",
            )

            other = tmp_path / "other"
            other.mkdir()
            (other / "hidden.txt").write_text("nope", encoding="utf-8")

            result = workspace_tree_payload(str(repo), default_cwd=str(tmp_path))

            self.assertEqual(result.path, str(repo))
            self.assertEqual(result.root.path, str(repo))
            self.assertTrue(result.root.is_dir)
            self.assertEqual(child_names(result.root), {"src"})

    def test_workspace_tree_payload_skips_heavy_directories(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = tmp_path / "repo"
            repo.mkdir()
            (repo / "node_modules").mkdir()
            (repo / "node_modules" / "package").mkdir()
            (repo / "package.json").write_text("{}\n", encoding="utf-8")

            result = workspace_tree_payload(str(repo), default_cwd=str(tmp_path))

            self.assertIn("package.json", child_names(result.root))
            self.assertNotIn("node_modules", child_names(result.root))
            self.assertEqual(result.root.hidden_child_count, 1)
            self.assertEqual(result.root.skipped_child_reason, "hidden_name")


if __name__ == "__main__":
    unittest.main()
