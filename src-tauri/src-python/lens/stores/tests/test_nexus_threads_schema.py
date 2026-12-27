"""The first-class Lens database retains Threads constraints and keys file data by ID."""
import sqlite3
from pathlib import Path

from lens.stores.comment_lifecycle import ensure_comment_lifecycle_schema
from lens.stores.comment_threads_migration import CURRENT_OBJECTS
from lens.stores.file_comments_schema import ensure_file_comments_schema
from lens.stores.ref_counters import REF_COUNTERS_STEP


def test_nexus_threads_preserve_tables_indexes_triggers_and_constraints():
    schema = Path(__file__).resolve().parents[5] / "storage/sqlite/threads.sql"
    ddl = schema.read_text(encoding="utf-8")
    catalog = "SELECT type, name, tbl_name, rtrim(sql, char(32, 10, 9, 13)) FROM sqlite_schema ORDER BY type, name"
    with sqlite3.connect(":memory:") as existing, sqlite3.connect(":memory:") as target:
        for _, _, statement in (REF_COUNTERS_STEP, *CURRENT_OBJECTS):
            existing.execute(statement)
        ensure_file_comments_schema(existing)
        ensure_comment_lifecycle_schema(existing)
        target.executescript(ddl)
        # New discussions also carry a unique entry address.
        assert any(row[1] == "address" and row[2:4] == ("TEXT", 1)
                   for row in target.execute("PRAGMA table_info(comment_entries)"))
        assert any([col[2] for col in target.execute(f"PRAGMA index_info({idx[1]})")] == ["address"]
                   for idx in target.execute("PRAGMA index_list(comment_entries)") if idx[2])
        # Compare the remaining DDL without the new implicit unique index.
        files = {"file_comment_anchors", "file_comment_baselines", "file_change_log", "file_owners"}
        expected = []
        for kind, name, table, sql in existing.execute(catalog):
            if table in files and sql:
                name = name.replace("_path", "_file")
                sql = (sql.replace("_path ON", "_file ON").replace("(path", "(file_id")
                       .replace("path TEXT PRIMARY KEY", "file_id TEXT PRIMARY KEY NOT NULL REFERENCES file_identities(file_id)")
                       .replace("path TEXT NOT NULL", "file_id TEXT NOT NULL REFERENCES file_identities(file_id)"))
            expected.append((kind, name, table, sql))
        def legacy_objects(rows):
            for kind, name, table, sql in rows:
                if table in {"file_identities", "comment_entry_attachments"} or (table == "comment_entries" and sql is None):
                    continue
                if table == "comment_entries" and kind == "table":
                    sql = sql.replace("            address TEXT NOT NULL UNIQUE,\n", "")
                yield kind, name, table, sql
        assert list(legacy_objects(target.execute(catalog))) == list(legacy_objects(expected))
        target.execute("PRAGMA foreign_keys = ON")
        for table in files:
            assert [row[2:5] for row in target.execute(f"PRAGMA foreign_key_list({table})")
                    if row[3] == "file_id"] == [("file_identities", "file_id", "file_id")]
        assert [row[2:5] for row in target.execute("PRAGMA foreign_key_list(comment_entry_attachments)")] == [
            ("comment_entries", "entry_id", "id")]
        before = target.execute("PRAGMA schema_version").fetchone()
        target.executescript(ddl)
        assert target.execute("PRAGMA schema_version").fetchone() == before
        assert target.execute("SELECT count(*) FROM comment_threads").fetchone() == (0,)
