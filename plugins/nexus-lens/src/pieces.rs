//! Per-worker assembly only. Incomplete uploads hold no database transaction.
use crate::{Error, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const SLICE: usize = 512 * 1024;
const MAX_BATCH: usize = 16 * 1024 * 1024;
const MAX_RESERVED: usize = 32 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Piece<'a> {
    id: &'a str,
    offset: usize,
    length: usize,
    data: &'a str,
}
struct Pending {
    bytes: Vec<u8>,
    length: usize,
    last: Instant,
}
#[derive(Default)]
pub(crate) struct Uploads(HashMap<String, Pending>);
pub(crate) enum Upload {
    Received(usize),
    Complete(Value),
}

impl Uploads {
    pub fn push(&mut self, request: &Value) -> Result<Upload> {
        self.0.retain(|_, entry| entry.last.elapsed() < IDLE);
        let invalid = || Error::invalid("invalid batch piece");
        if request.as_object().is_none_or(|args| args.len() != 1) {
            return Err(invalid());
        }
        let Piece {
            id,
            length,
            offset,
            data,
        } = Piece::deserialize(&request["piece"]).map_err(|_| invalid())?;
        if id.trim().is_empty()
            || id.len() > 256
            || length > MAX_BATCH
            || offset >= length
            || data.len() > SLICE.div_ceil(3) * 4
        {
            return Err(invalid());
        }
        let part = STANDARD.decode(data).map_err(|_| invalid())?;
        if part.len() != (length - offset).min(SLICE) {
            return Err(invalid());
        }
        if offset == 0 {
            if self.0.contains_key(id) {
                return Err(invalid());
            }
            let reserved: usize = self.0.values().map(|entry| entry.length).sum();
            if reserved + length > MAX_RESERVED {
                return Err(Error::Refused(
                    "rate_limited",
                    "too many pending batch bytes".into(),
                ));
            }
            self.0.insert(
                id.into(),
                Pending {
                    bytes: Vec::with_capacity(length),
                    length,
                    last: Instant::now(),
                },
            );
        }
        let entry = self.0.get_mut(id).ok_or_else(invalid)?;
        if entry.length != length || entry.bytes.len() != offset {
            return Err(invalid());
        }
        entry.bytes.extend(part);
        entry.last = Instant::now();
        if entry.bytes.len() < length {
            return Ok(Upload::Received(entry.bytes.len()));
        }
        let complete = self.0.remove(id).ok_or_else(invalid)?;
        let batch: Value = serde_json::from_slice(&complete.bytes).map_err(|_| invalid())?;
        if !batch.is_object() || batch.get("piece").is_some() {
            return Err(invalid());
        }
        Ok(Upload::Complete(batch))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Continuation {
    pub offset: usize,
    pub seq: u64,
}
pub(crate) fn row(bytes: &[u8], offset: usize, truncated: bool) -> Result<Value> {
    if offset >= bytes.len() || !offset.is_multiple_of(SLICE) {
        return Err(Error::invalid("invalid row piece offset"));
    }
    let data = STANDARD.encode(&bytes[offset..bytes.len().min(offset + SLICE)]);
    Ok(
        json!({"rows":[],"truncated":truncated,"piece":{"offset":offset,"length":bytes.len(),"data":data}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_offsets_lengths_and_aggregate_budget_and_expires_idle_uploads() {
        let mut uploads = Uploads::default();
        let mut p = json!({"piece":{"id":"a","offset":0,"length":MAX_BATCH+1,"data":STANDARD.encode(vec![0;SLICE])}});
        assert!(uploads.push(&p).is_err());
        p["piece"]["length"] = json!(MAX_BATCH);
        assert!(matches!(uploads.push(&p), Ok(Upload::Received(SLICE))));
        assert!(uploads.push(&p).is_err());
        p["piece"]["offset"] = json!(SLICE * 2);
        assert!(uploads.push(&p).is_err());
        p["piece"]["offset"] = json!(SLICE);
        p["piece"]["length"] = json!(MAX_BATCH - 1);
        assert!(uploads.push(&p).is_err());
        p["piece"]["length"] = json!(MAX_BATCH);
        p["piece"]["offset"] = json!(0);
        p["piece"]["id"] = json!("b");
        assert!(uploads.push(&p).is_ok());
        p["piece"]["id"] = json!("c");
        assert!(matches!(
            uploads.push(&p),
            Err(Error::Refused("rate_limited", _))
        ));
        uploads.0.get_mut("a").unwrap().last -= IDLE;
        assert!(uploads.push(&p).is_ok());
        assert!(!uploads.0.contains_key("a"));
        p["piece"]["id"] = json!("a");
        p["piece"]["offset"] = json!(SLICE);
        assert!(uploads.push(&p).is_err());
    }
}
