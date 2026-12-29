//! Additive declarations from the host. DDL shares the transaction of its receipt and change.
use std::collections::{HashMap, HashSet};

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

use crate::{Error, Result};

/// Use the same names throughout the protocol. SQLite folds case and has hidden row aliases.
fn identifier(name: &str) -> Result<String> {
    if name.len() > 64
        || !name.starts_with(|c: char| c.is_ascii_lowercase())
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        || name.starts_with("sqlite_")
        || name.starts_with("pragma_")
        || matches!(name, "rowid" | "oid")
    {
        return Err(Error::invalid("invalid or reserved identifier"));
    }
    Ok(format!(r#""{name}""#))
}

pub fn table(name: &str) -> Result<String> {
    identifier(name)
}

pub fn column(name: &str) -> Result<String> {
    identifier(name)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Table {
    name: String,
    columns: Vec<Column>,
    #[serde(default)]
    unique: Vec<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    not_null: bool,
    default: Option<Value>,
}

impl Column {
    // SQLite DDL has no bind parameters. Only encode scalar literals of the declared type.
    fn literal(&self) -> Result<Option<String>> {
        let value = match (&*self.kind, &self.default) {
            ("TEXT" | "INTEGER" | "REAL" | "BLOB", None) => return Ok(None),
            ("TEXT", Some(Value::String(s))) if !s.contains('\0') => {
                format!("'{}'", s.replace('\'', "''"))
            }
            ("INTEGER", Some(Value::Number(n))) if n.is_i64() => n.to_string(),
            ("REAL", Some(Value::Number(n))) => n.to_string(),
            _ => return Err(Error::invalid("unsupported column type or default")),
        };
        Ok(Some(value))
    }
}

/// All changes are additive. An omitted column or key stays in place.
pub fn apply(db: &Connection, request: &Value) -> Result<Vec<u64>> {
    if db.is_autocommit() {
        return Err(Error::invalid("tables requires a transaction"));
    }
    let tables: Vec<Table> = serde_json::from_value(request["tables"].clone())
        .map_err(|_| Error::invalid("invalid table declaration"))?;
    if !(1..=64).contains(&tables.len()) {
        return Err(Error::invalid("expected 1 to 64 tables"));
    }
    let mut names = HashSet::new();
    tables
        .iter()
        .map(|item| {
            if !names.insert(&item.name) {
                return Err(Error::invalid("duplicate table"));
            }
            apply_table(db, item)
        })
        .collect()
}

fn apply_table(db: &Connection, item: &Table) -> Result<u64> {
    let quoted = table(&item.name)?;
    if !(1..=256).contains(&item.columns.len()) || item.unique.len() > 64 {
        return Err(Error::invalid("invalid column or key count"));
    }
    let mut stmt =
        db.prepare(r#"SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?1)"#)?;
    let mut existing = stmt
        .query_map([&item.name], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ),
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let create = existing.is_empty();
    if !create && existing.remove("_writer") != Some(("TEXT".into(), true, None)) {
        return Err(Error::conflict("unmanaged table"));
    }

    let mut additions = Vec::new();
    let mut declared = HashSet::new();
    for col in &item.columns {
        let name = column(&col.name)?;
        if !declared.insert(&col.name) {
            return Err(Error::invalid("duplicate column"));
        }
        let literal = col.literal()?;
        if let Some(old) = existing.get(&col.name) {
            if old != &(col.kind.clone(), col.not_null, literal) {
                return Err(Error::conflict("incompatible column declaration"));
            }
            continue;
        }
        let mut definition = format!("{name} {}", col.kind);
        if col.not_null {
            definition.push_str(" NOT NULL");
        }
        if let Some(value) = literal {
            definition.push_str(" DEFAULT ");
            definition.push_str(&value);
        }
        additions.push(definition);
    }

    let mut changes = 0;
    if create {
        let columns = additions.join(", ");
        db.execute(
            &format!("CREATE TABLE {quoted} ({columns}, _writer TEXT NOT NULL)"),
            [],
        )?;
        changes += 1;
    } else {
        for definition in additions {
            db.execute(&format!("ALTER TABLE {quoted} ADD COLUMN {definition}"), [])?;
            changes += 1;
        }
    }

    for key in &item.unique {
        if key.is_empty() || key.len() > 64 {
            return Err(Error::invalid("invalid unique key length"));
        }
        let mut seen = HashSet::new();
        let mut columns = Vec::new();
        // Length prefixes disambiguate names containing underscores.
        let mut index = format!("_unique_{}_{}", item.name.len(), item.name);
        for name in key {
            if !seen.insert(name) || !(declared.contains(name) || existing.contains_key(name)) {
                return Err(Error::invalid("duplicate or unknown key column"));
            }
            columns.push(column(name)?);
            index.push_str(&format!("_{}_{name}", name.len()));
        }
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?1)",
            [&index],
            |row| row.get(0),
        )?;
        if !exists {
            let cols = columns.join(", ");
            db.execute(
                &format!(r#"CREATE UNIQUE INDEX "{index}" ON {quoted} ({cols})"#),
                [],
            )?;
            changes += 1;
        }
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declaring_again_keeps_rows_and_adds_a_literal_default() {
        let mut db = Connection::open_in_memory().unwrap();
        let tx = db.transaction().unwrap();
        let mut req = json!({"tables":[{"name":"items","columns":[
            {"name":"id","type":"INTEGER","notNull":true}
        ],"unique":[["id"]]}]});
        assert_eq!(apply(&tx, &req).unwrap(), [2]);
        tx.execute("INSERT INTO items (id,_writer) VALUES (1,'one')", [])
            .unwrap();
        assert!(
            tx.execute("INSERT INTO items (id,_writer) VALUES (1,'two')", [])
                .is_err()
        );
        let value = "it's a literal'); DROP TABLE items; --";
        req["tables"][0]["columns"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"title","type":"TEXT","notNull":true,"default":value}));
        assert_eq!(apply(&tx, &req).unwrap(), [1]);
        assert_eq!(apply(&tx, &req).unwrap(), [0]);
        assert_eq!(
            tx.query_row("SELECT title FROM items", [], |r| r.get::<_, String>(0))
                .unwrap(),
            value
        );
        req["tables"][0]["columns"][0]["type"] = json!("REAL");
        assert!(apply(&tx, &req).is_err());
    }

    #[test]
    fn a_late_bad_key_rolls_back_every_table() {
        let mut db = Connection::open_in_memory().unwrap();
        let tx = db.transaction().unwrap();
        let req = json!({"tables":[
            {"name":"first","columns":[{"name":"id","type":"TEXT"}]},
            {"name":"second","columns":[{"name":"id","type":"TEXT"}],"unique":[["missing"]]}
        ]});
        assert!(apply(&tx, &req).is_err());
        tx.rollback().unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn rejects_raw_ddl_and_reserved_identifiers() {
        for name in [
            "_writer",
            "_receipts",
            "SQLITE_SCHEMA",
            "sqlite_master",
            "pragma_database_list",
            "bad\"",
            "rowid",
        ] {
            assert!(identifier(name).is_err());
        }
        let mut db = Connection::open_in_memory().unwrap();
        let tx = db.transaction().unwrap();
        for col in [
            json!({"name":"id","type":"TEXT CHECK (0)"}),
            json!({"name":"id","type":"TEXT","sql":"SELECT 1"}),
            json!({"name":"_writer","type":"TEXT"}),
        ] {
            assert!(apply(&tx, &json!({"tables":[{"name":"items","columns":[col]}]})).is_err());
        }
    }
}
