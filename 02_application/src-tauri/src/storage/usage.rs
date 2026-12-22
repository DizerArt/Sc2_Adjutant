//! Local, content-free inference ledger. Review cache eviction, credential
//! removal and repeated history reads must not change its totals.
use super::{Store, error};
use crate::coach::RouterChoice;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

fn append(
    db: &Connection,
    id: &str,
    at: &str,
    kind: &str,
    model: &str,
    usage: &Value,
) -> Result<(), String> {
    let input = usage["input"].as_u64();
    let output = usage["output"].as_u64();
    let counts = input.zip(output).filter(|(i, o)| {
        i.checked_add(*o).is_some_and(|total| {
            total <= 10_000_000 && usage["total"].as_u64().is_none_or(|t| t == total)
        })
    });
    let money = |field: &str| {
        usage[field]
            .as_f64()
            .filter(|v| (0.0..=100_000.).contains(v))
            .map(|d| (d * 1e9).round() as i64)
    };
    let charged = money("billedUsd");
    let estimate = if charged.is_none() {
        money("estimatedUsd")
    } else {
        None
    };
    db.execute(
        "INSERT OR IGNORE INTO compose_ai_usage(event,at,kind,model,input,output,charged,estimate)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            id,
            at,
            kind,
            model,
            counts.map(|c| c.0 as i64),
            counts.map(|c| c.1 as i64),
            charged,
            estimate
        ],
    )
    .map_err(error)?;
    Ok(())
}

impl Store {
    pub(super) fn ensure_usage_ledger(&self) -> Result<(), String> {
        let mut db = self.lock()?;
        let tx = db.transaction().map_err(error)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS compose_ai_usage(
            event TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
            input INTEGER, output INTEGER, charged INTEGER, estimate INTEGER);
            CREATE INDEX IF NOT EXISTS compose_ai_usage_at ON compose_ai_usage(at);",
        )
        .map_err(error)?;
        let new = tx
            .execute(
                "INSERT OR IGNORE INTO compose_meta(key,body) VALUES('ai-usage-v1','true')",
                [],
            )
            .map_err(error)?;
        if new > 0 {
            // Previous releases saved only OpenAI reviews. Never import free
            // previews, names, times in a replay, or raw provider responses.
            let mut query = tx
                .prepare("SELECT seq,body FROM compose_coach_runs")
                .map_err(error)?;
            let mut rows = query.query([]).map_err(error)?;
            while let Some(row) = rows.next().map_err(error)? {
                let body: String = row.get(1).map_err(error)?;
                let Ok(run) = serde_json::from_str::<Value>(&body) else {
                    continue;
                };
                let Some(model) = run["model"].as_str().filter(|m| {
                    m.starts_with("gpt-")
                        && m.len() <= 96
                        && m.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-.".contains(&c))
                }) else {
                    continue;
                };
                let event = run["id"]
                    .as_str()
                    .and_then(|v| uuid::Uuid::parse_str(v).ok())
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| {
                        format!("legacy-{}", row.get::<_, i64>(0).unwrap_or_default())
                    });
                let at = run["createdAt"]
                    .as_str()
                    .filter(|v| chrono::DateTime::parse_from_rfc3339(v).is_ok())
                    .unwrap_or("");
                append(&tx, &event, at, "review", model, &run["usage"])?;
            }
        }
        tx.commit().map_err(error)
    }

    pub(crate) fn log_usage(
        &self,
        id: &str,
        at: &str,
        kind: &str,
        model: &str,
        usage: &Value,
    ) -> Result<(), String> {
        let db = self.lock()?;
        append(&db, id, at, kind, model, usage)
    }

    pub(crate) fn usage_summary(&self, period: &str) -> Result<Value, String> {
        if !matches!(period, "all" | "month" | "today") {
            return Err("coach_storage".into());
        }
        let db = self.lock()?;
        let mut statement=db.prepare(
            "SELECT model,kind,count(*),count(input),sum(input),sum(output),
               count(charged),sum(charged),count(estimate),sum(estimate) FROM compose_ai_usage
             WHERE ?1='all' OR (?1='month' AND strftime('%Y-%m',at,'localtime')=strftime('%Y-%m','now','localtime'))
                OR (?1='today' AND date(at,'localtime')=date('now','localtime'))
             GROUP BY model,kind ORDER BY model,kind").map_err(error)?;
        let rows = statement
            .query_map([period], |r| {
                let n = |col: usize| r.get::<_, Option<i64>>(col).map(|v| v.unwrap_or_default());
                Ok(
                    json!({"model":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,
                "requests":n(2)?,"metered":n(3)?,"input":n(4)?,"output":n(5)?,
                "billedCount":n(6)?,"billedUsd":n(7)? as f64/1e9,
                "estimatedCount":n(8)?,"estimatedUsd":n(9)? as f64/1e9}),
                )
            })
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        Ok(Value::Array(rows))
    }

    pub(crate) fn router_catalog(&self) -> Result<Vec<RouterChoice>, String> {
        use rusqlite::OptionalExtension;
        let s: Option<String> = self
            .lock()?
            .query_row(
                "SELECT body FROM compose_meta WHERE key='router-models-v1'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "coach_storage")?;
        Ok(s.and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    }
    pub(crate) fn save_router_catalog(&self, ids: &[RouterChoice]) -> Result<(), String> {
        self.lock()?.execute("INSERT INTO compose_meta(key,body) VALUES('router-models-v1',?1) ON CONFLICT(key) DO UPDATE SET body=excluded.body",
            [json!(ids).to_string()]).map_err(|_|"coach_storage")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ledger_backfills_once_and_survives_cache_eviction() {
        let folder = tempfile::tempdir().unwrap();
        let db = Store::open(folder.path().into()).unwrap();
        let legacy = json!({"model":"gpt-6-luna","createdAt":"2020-06-01T10:00:00Z",
            "review":{"summary":"private"},"usage":{"input":40,"output":30,"total":70,"estimatedUsd":0.002}});
        {
            let conn = db.lock().unwrap();
            conn.execute("DELETE FROM compose_meta WHERE key='ai-usage-v1'", [])
                .unwrap();
            for _ in 0..55 {
                conn.execute(
                    "INSERT INTO compose_coach_runs(scope,body) VALUES('one',?1)",
                    [legacy.to_string()],
                )
                .unwrap();
            }
        }
        drop(db);
        let db = Store::open(folder.path().into()).unwrap();
        let now = crate::domain::now();
        for _ in 0..2 {
            db.log_usage(
                "one",
                &now,
                "tags",
                "openrouter:qwen/qwen3.6-plus",
                &json!({"input":10,"output":20,"billedUsd":0.00000125,"estimatedUsd":1}),
            )
            .unwrap();
        }
        db.log_usage(
            "two",
            &now,
            "tags",
            "openrouter:qwen/qwen3.6-plus",
            &Value::Null,
        )
        .unwrap();
        db.log_usage(
            "three",
            &now,
            "review",
            "kimi:kimi-k3",
            &json!({"input":4,"output":2}),
        )
        .unwrap();
        db.clear_coach_cache().unwrap();
        drop(db);
        let db = Store::open(folder.path().into()).unwrap();
        let all = db.usage_summary("all").unwrap();
        assert_eq!(all.as_array().unwrap().len(), 3);
        assert_eq!(all[0]["requests"], 55);
        assert_eq!(all[0]["estimatedUsd"], 0.11);
        assert_eq!(all[0]["input"], 2200);
        assert_eq!(all[2]["requests"], 2);
        assert_eq!(all[2]["metered"], 1);
        assert_eq!(all[2]["billedUsd"], 0.00000125);
        assert_eq!(all[2]["estimatedCount"], 0);
        assert!(!all.to_string().contains("private"));
        assert_eq!(
            db.usage_summary("month").unwrap().as_array().unwrap().len(),
            2
        );
        assert_eq!(
            db.usage_summary("today").unwrap().as_array().unwrap().len(),
            2
        );
        assert!(db.usage_summary("bad").is_err());
    }
}
