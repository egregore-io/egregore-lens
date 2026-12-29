//! Row operations inside the caller's transaction. Only validated identifiers
//! and fixed SQL fragments enter a statement. All values are bound separately.
use crate::{Error, Result, schema};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{Map, Value, json};

type Row = Map<String, Value>;

fn bind(value: &Value) -> Result<Sql> {
    Ok(match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Sql::Integer(i)
            } else if n.is_f64() {
                Sql::Real(n.as_f64().ok_or_else(|| Error::invalid("invalid number"))?)
            } else {
                return Err(Error::invalid("integer outside SQLite range"));
            }
        }
        Value::String(s) => Sql::Text(s.clone()),
        Value::Object(m) if m.len() == 1 && m.contains_key("$blobBase64") => {
            let encoded = m["$blobBase64"]
                .as_str()
                .ok_or_else(|| Error::invalid("expected base64 string"))?;
            Sql::Blob(
                URL_SAFE_NO_PAD
                    .decode(encoded)
                    .map_err(|_| Error::invalid("invalid base64"))?,
            )
        }
        _ => Sql::Text(value.to_string()),
    })
}

// SQLite exposes some virtual tables by name even when no schema created them.
fn managed_table(db: &Connection, name: &str) -> Result<String> {
    let quoted = schema::table(name)?;
    let exists: bool = db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1 COLLATE NOCASE)
         AND EXISTS(SELECT 1 FROM pragma_table_info(?1)
            WHERE name='_writer' AND type='TEXT' AND [notnull]=1 AND dflt_value IS NULL)"
    )?.query_row([name], |row| row.get(0))?;
    if !exists {
        return Err(Error::invalid("unknown table"));
    }
    Ok(quoted)
}

fn column(name: &str) -> Result<String> {
    if name == "_writer" {
        Ok("\"_writer\"".into())
    } else {
        schema::column(name)
    }
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    col: String,
    op: String,
    value: Option<Value>,
}

fn where_clause(filters: &[Filter], args: &mut Vec<Sql>) -> Result<String> {
    if filters.is_empty() {
        return Ok(String::new());
    }
    if filters.len() > 32 {
        return Err(Error::invalid("too many filters"));
    }
    let mut conditions = Vec::new();
    for f in filters {
        // Qualifying the column also prevents SQLite's legacy fallback
        // from treating an unknown double-quoted name as a string literal.
        let col = format!("t.{}", column(&f.col)?);
        let op = match f.op.as_str() {
            "is_null" | "is_not_null" => {
                let condition = if f.op == "is_null" {
                    "IS NULL"
                } else {
                    "IS NOT NULL"
                };
                conditions.push(format!("{col} {condition}"));
                continue;
            }
            "in" => {
                let list = f
                    .value
                    .as_ref()
                    .and_then(Value::as_array)
                    .filter(|list| (1..=256).contains(&list.len()))
                    .ok_or_else(|| Error::invalid("in needs 1..256 values"))?;
                for v in list {
                    args.push(bind(v)?);
                }
                conditions.push(format!("{col} IN ({})", placeholders(list.len())));
                continue;
            }
            "eq" => "=",
            "ne" => "!=",
            "lt" => "<",
            "lte" => "<=",
            "gt" => ">",
            "gte" => ">=",
            "like" => "LIKE",
            _ => return Err(Error::invalid("unknown filter operator")),
        };
        args.push(bind(
            f.value
                .as_ref()
                .ok_or_else(|| Error::invalid("missing filter value"))?,
        )?);
        conditions.push(format!("{col} {op} ?"));
    }
    Ok(format!(" WHERE {}", conditions.join(" AND ")))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    col: String,
    dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Read {
    table: String,
    #[serde(default)]
    columns: Vec<String>,
    #[serde(default)]
    filter: Vec<Filter>,
    #[serde(default)]
    order_by: Vec<Order>,
    limit: Option<usize>,
    offset: Option<u64>,
}

pub fn read(db: &Connection, request: &Value, piece_offset: Option<usize>) -> Result<Value> {
    let r: Read = Read::deserialize(request).map_err(|_| Error::invalid("invalid read"))?;
    let table = managed_table(db, &r.table)?;
    let mut columns = Vec::new();
    for name in r.columns {
        columns.push(format!("t.{}", column(&name)?));
    }
    if columns.is_empty() {
        columns.push("t.*".into());
    }
    let mut args = Vec::new();
    let mut sql = format!("SELECT {} FROM {table} AS t", columns.join(","));
    sql += &where_clause(&r.filter, &mut args)?;
    for (i, order) in r.order_by.iter().enumerate() {
        let col = if order.col == "insertion_order" {
            "rowid".into()
        } else {
            column(&order.col)?
        };
        let direction = match order.dir.as_deref() {
            None | Some("asc") => "ASC",
            Some("desc") => "DESC",
            _ => return Err(Error::invalid("unknown order direction")),
        };
        sql += if i == 0 { " ORDER BY " } else { ", " };
        sql += &format!("t.{col} {direction}");
    }
    // Every declared table has a rowid. Resolve ties before applying OFFSET.
    sql += if r.order_by.is_empty() {
        " ORDER BY t.rowid"
    } else {
        ", t.rowid"
    };
    let limit = r.limit.unwrap_or(500).clamp(1, 2000);
    sql += " LIMIT ? OFFSET ?";
    args.push(Sql::Integer((limit + 1) as i64));
    args.push(Sql::Integer(
        i64::try_from(r.offset.unwrap_or_default())
            .map_err(|_| Error::invalid("offset out of range"))?,
    ));
    let mut stmt = db.prepare(&sql)?;
    let names: Vec<_> = stmt.column_names().into_iter().map(String::from).collect();
    let mut cursor = stmt.query(params_from_iter(args))?;
    let mut remaining = crate::PAGE_BYTES;
    let mut rows = Vec::new();
    while let Some(row) = cursor.next()? {
        if rows.len() == limit {
            return Ok(json!({"rows":rows,"truncated":true}));
        }
        let mut out = Row::new();
        for (i, key) in names.iter().enumerate() {
            let value = match row.get::<_, Sql>(i)? {
                Sql::Null => Value::Null,
                Sql::Integer(n) => Value::from(n),
                Sql::Real(n) => Value::from(n),
                Sql::Text(s) => Value::String(s),
                Sql::Blob(b) => json!({"$blobBase64": URL_SAFE_NO_PAD.encode(b)}),
            };
            out.insert(key.clone(), value);
        }
        let encoded = serde_json::to_vec(&out).map_err(|_| Error::invalid("cannot encode row"))?;
        let bytes = encoded.len() + 1;
        if bytes > remaining {
            if rows.is_empty() {
                return crate::pieces::row(
                    &encoded,
                    piece_offset.unwrap_or_default(),
                    cursor.next()?.is_some(),
                );
            }
            return Ok(json!({"rows":rows,"truncated":true}));
        }
        if piece_offset.is_some() {
            return Err(Error::invalid("unexpected continuation"));
        }
        remaining -= bytes;
        rows.push(out);
    }
    if piece_offset.is_some() {
        return Err(Error::invalid("row no longer available"));
    }
    Ok(json!({"rows":rows,"truncated":false}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expect {
    min: Option<u64>,
    max: Option<u64>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Insert {
        row: Option<Row>,
        rows: Option<Vec<Row>>,
    },
    Upsert {
        row: Option<Row>,
        rows: Option<Vec<Row>>,
        #[serde(rename = "conflictColumns")]
        conflict_columns: Vec<String>,
    },
    Update {
        set: Row,
        filter: Vec<Filter>,
    },
    Delete {
        filter: Vec<Filter>,
    },
}

fn fields(row: &Row, writer: &str) -> Result<(Vec<String>, Vec<Sql>)> {
    if row.is_empty() {
        return Err(Error::invalid("empty row"));
    }
    let mut columns = Vec::new();
    let mut args = Vec::new();
    for (key, value) in row {
        if key.eq_ignore_ascii_case("_writer") {
            return Err(Error::invalid("reserved column"));
        }
        columns.push(schema::column(key)?);
        args.push(bind(value)?);
    }
    columns.push("\"_writer\"".into());
    args.push(Sql::Text(writer.into()));
    Ok((columns, args))
}

fn insert(
    db: &Connection,
    table: &str,
    rows: &[Row],
    conflict: Option<&[String]>,
    writer: &str,
) -> Result<u64> {
    if !(1..=2000).contains(&rows.len()) {
        return Err(Error::invalid("expected 1..2000 rows"));
    }
    let mut count = 0;
    for row in rows {
        let (columns, args) = fields(row, writer)?;
        let mut sql = format!(
            "INSERT INTO {table} ({}) VALUES ({})",
            columns.join(","),
            placeholders(args.len())
        );
        if let Some(keys) = conflict {
            if keys.is_empty() || keys.iter().any(|key| !row.contains_key(key)) {
                return Err(Error::invalid("expected conflict columns in row"));
            }
            let keys = keys
                .iter()
                .map(|k| schema::column(k))
                .collect::<Result<Vec<_>>>()?;
            let changes = columns
                .iter()
                .filter(|c| !keys.contains(c))
                .map(|c| format!("{c}=excluded.{c}"))
                .collect::<Vec<_>>();
            sql += &format!(" ON CONFLICT ({})", keys.join(","));
            if changes.len() == 1 {
                // The only non-key field is the writer. No business value changed.
                sql += " DO NOTHING";
            } else {
                sql += &format!(" DO UPDATE SET {}", changes.join(","));
            }
        }
        count += db.prepare_cached(&sql)?.execute(params_from_iter(args))? as u64;
    }
    Ok(count)
}

pub fn write(db: &Connection, op: &Value, writer: &str) -> Result<u64> {
    let mut input = op
        .as_object()
        .cloned()
        .ok_or_else(|| Error::invalid("expected write"))?;
    let table = input
        .remove("table")
        .ok_or_else(|| Error::invalid("missing table"))?;
    let table = managed_table(
        db,
        table
            .as_str()
            .ok_or_else(|| Error::invalid("invalid table"))?,
    )?;
    let guard = input
        .remove("expectChanges")
        .map(Expect::deserialize)
        .transpose()
        .map_err(|_| Error::invalid("invalid expectChanges"))?;
    let action = Action::deserialize(Value::Object(input))
        .map_err(|_| Error::invalid("invalid operation"))?;
    match &action {
        Action::Update { filter, .. } | Action::Delete { filter } if filter.is_empty() => {
            return Err(Error::invalid(
                "update and delete require a nonempty filter",
            ));
        }
        _ => {}
    }
    let count = match action {
        Action::Insert { row, rows } => insert(db, &table, &one_or_many(row, rows)?, None, writer)?,
        Action::Upsert {
            row,
            rows,
            conflict_columns,
        } => insert(
            db,
            &table,
            &one_or_many(row, rows)?,
            Some(&conflict_columns),
            writer,
        )?,
        Action::Update { set, filter } => {
            let (columns, mut args) = fields(&set, writer)?;
            let assignments = columns
                .iter()
                .map(|c| format!("{c}=?"))
                .collect::<Vec<_>>()
                .join(",");
            let clause = where_clause(&filter, &mut args)?;
            db.execute(
                &format!("UPDATE {table} AS t SET {assignments}{clause}"),
                params_from_iter(args),
            )? as u64
        }
        Action::Delete { filter } => {
            let mut args = Vec::new();
            let clause = where_clause(&filter, &mut args)?;
            db.execute(
                &format!("DELETE FROM {table} AS t{clause}"),
                params_from_iter(args),
            )? as u64
        }
    };
    if let Some(guard) = guard {
        let min = guard.min.unwrap_or(0);
        let max = guard.max.unwrap_or(u64::MAX);
        if min > max {
            return Err(Error::invalid("min exceeds max"));
        }
        if !(min..=max).contains(&count) {
            return Err(Error::conflict("unexpected number of changed rows"));
        }
    }
    Ok(count)
}

fn one_or_many(row: Option<Row>, rows: Option<Vec<Row>>) -> Result<Vec<Row>> {
    match (row, rows) {
        (Some(row), None) => Ok(vec![row]),
        (None, Some(rows)) => Ok(rows),
        _ => Err(Error::invalid("expected row or rows")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE objects (id TEXT PRIMARY KEY, value BLOB, _writer TEXT NOT NULL)",
        )
        .unwrap();
        db
    }

    #[test]
    fn binds_values_and_preserves_blobs_and_caller() -> Result<()> {
        let db = setup();
        let payload = json!({"$blobBase64":"_wA"});
        let id = "a' OR 1=1 --";
        let insert = json!({"table":"objects","op":"insert","rows":[{"id":"b"},{"id":id,"value":payload}],"expectChanges":{"min":2,"max":2}});
        assert_eq!(write(&db, &insert, "one")?, 2);
        let request =
            json!({"table":"objects","orderBy":[{"col":"insertion_order","dir":"desc"}],"limit":1});
        assert_eq!(
            read(&db, &request, None)?,
            json!({"rows":[{"id":id,"value":payload,"_writer":"one"}],"truncated":true})
        );
        let filter = json!([{"op":"eq","col":"id","value":id}]);
        assert_eq!(
            write(
                &db,
                &json!({"table":"objects","op":"update","set":{"value":true},"filter":filter}),
                "two"
            )?,
            1
        );
        assert_eq!(
            write(
                &db,
                &json!({"table":"objects","op":"upsert","row":{"id":"b","value":2},"conflictColumns":["id"]}),
                "three"
            )?,
            1
        );
        let query = json!({"table":"objects","columns":["value","_writer"],"filter":[{"col":"id","op":"in","value":["b",id]}],"orderBy":[{"col":"value"}],"offset":1});
        assert_eq!(
            read(&db, &query, None)?,
            json!({"rows":[{"value":2,"_writer":"three"}],"truncated":false})
        );
        assert_eq!(
            write(
                &db,
                &json!({"table":"objects","op":"delete","filter":filter}),
                "one"
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn rejects_unbound_names_and_missing_filters() {
        let db = setup();
        for col in ["missing", "id; DELETE FROM objects"] {
            assert!(read(&db, &json!({"table":"objects","columns":[col]}), None).is_err());
        }
        assert!(read(&db, &json!({"table":"pragma_table_list"}), None).is_err());
        for op in [
            json!({"op":"insert","table":"objects","row":{"id":"first","_WRITER":"other"}}),
            json!({"op":"delete","table":"objects"}),
            json!({"op":"update","table":"objects","set":{"_writer":"other"},"filter":[]}),
            json!({"op":"delete","table":"objects","filter":[{"col":"id","op":"eq"}]}),
        ] {
            assert!(write(&db, &op, "one").is_err());
        }
    }

    #[test]
    fn failed_guard_aborts_callers_transaction() -> Result<()> {
        let mut db = setup();
        {
            let tx = db.transaction()?;
            let op = json!({"op":"insert","table":"objects","row":{"id":"first"},"expectChanges":{"max":0}});
            assert!(matches!(
                write(&tx, &op, "one"),
                Err(Error::Refused("precondition_failed", _))
            ));
        }
        assert_eq!(
            read(&db, &json!({"table":"objects"}), None)?["rows"],
            json!([])
        );
        Ok(())
    }
}
