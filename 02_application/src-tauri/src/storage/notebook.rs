//! Map and build notes have no lifetime dependency on a match or its replay cache.
//! Player notes stay in their original profile and are never copied here.
use super::{Store, domain, error};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::LazyLock;
use uuid::Uuid;

pub(crate) const MAX_STEPS: usize = 4096;
pub(crate) static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../resources/sc2-build-catalog.json"))
        .expect("bundled build catalog")
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Step {
    second: u16,
    item: String,
    count: u8,
    comment: String,
    // Legacy plans and hand-placed steps use the standard production time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration: Option<u16>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    estimated: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "lowercase")]
enum Content {
    Note {
        title: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<Vec<Vec<String>>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        headers: Option<Vec<String>>,
    },
    Map {
        title: String,
        text: String,
    },
    Build {
        title: String,
        text: String,
        race: String,
        steps: Vec<Step>,
    },
}

impl Content {
    fn validate(&mut self) -> Result<(), String> {
        let (title, text) = match self {
            Self::Note {
                title,
                text,
                table,
                headers,
            } => {
                // A scratch note can be completely empty. Preserve whitespace in
                // the text and cells, including leading zeroes and pasted values.
                *title = title.trim().to_owned();
                if title.chars().count() > 120 || text.chars().count() > 16000 {
                    return Err("note_length".into());
                }
                if let Some(names) = headers {
                    let width = table
                        .as_ref()
                        .and_then(|rows| rows.first())
                        .ok_or("note_table")?
                        .len();
                    if names.len() != width || names.len() > 32 {
                        return Err("note_table".into());
                    }
                    for name in names.iter_mut() {
                        if name.chars().count() > 120 || name.chars().any(char::is_control) {
                            return Err("note_table".into());
                        }
                        *name = name.trim().to_owned();
                    }
                    // Store only overrides. Clearing the last title restores a legacy sheet.
                    if names.iter().all(String::is_empty) {
                        *headers = None;
                    }
                }
                if let Some(rows) = table {
                    let width = rows.first().map_or(0, Vec::len);
                    if !(1..=200).contains(&rows.len())
                        || !(1..=32).contains(&width)
                        || rows.iter().any(|r| r.len() != width)
                    {
                        return Err("note_table".into());
                    }
                    let mut size = 0;
                    for cell in rows.iter().flatten() {
                        let length = cell.chars().count();
                        size += length;
                        if length > 500 || size > 128_000 {
                            return Err("note_table".into());
                        }
                    }
                }
                return Ok(());
            }
            Self::Map { title, text } => {
                if text.trim().is_empty() {
                    return Err("note_text".into());
                }
                (title, text)
            }
            Self::Build {
                title,
                text,
                race,
                steps,
            } => {
                let groups = CATALOG
                    .get(race.as_str())
                    .and_then(Value::as_object)
                    .ok_or("note_race")?;
                if steps.len() > MAX_STEPS || (steps.is_empty() && text.trim().is_empty()) {
                    return Err("note_steps".into());
                }
                for step in steps.iter_mut() {
                    step.comment = step.comment.trim().to_owned();
                    let valid = if step.item == "action" {
                        !step.comment.is_empty() && step.count == 1
                    } else {
                        groups.values().any(|g| {
                            g.as_array().is_some_and(|items| {
                                items.iter().any(|v| v.as_str() == Some(&step.item))
                            })
                        })
                    };
                    if !valid
                        || step.second > 7200
                        || (step.estimated && step.duration.unwrap_or_default() == 0)
                        || step.duration.is_some_and(|time| {
                            if step.item == "action" || step.item == "MULE" {
                                time != 0
                            } else {
                                !(1..=7200).contains(&time)
                            }
                        })
                        || !(1..=200).contains(&step.count)
                        || step.comment.chars().count() > 240
                    {
                        return Err("note_step".into());
                    }
                }
                // A stable sort preserves the player's order for simultaneous actions.
                steps.sort_by_key(|step| step.second);
                (title, text)
            }
        };
        *title = title.trim().to_owned();
        *text = text.trim().to_owned();
        if title.is_empty() || title.chars().count() > 120 || text.chars().count() > 16000 {
            return Err("note_length".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Version {
    id: String,
    revision: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Save {
    previous: Option<Version>,
    content: Content,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MapMark {
    id: String,
    pinned: bool,
    struck: bool,
}

impl Store {
    pub(super) fn set_map_mark(&self, payload: Value) -> Result<Value, String> {
        let mark: MapMark = serde_json::from_value(payload).map_err(|_| "map_mark")?;
        if mark.id.trim().is_empty()
            || mark.id.chars().count() > 256
            || mark.id.chars().any(char::is_control)
        {
            return Err("map_mark".into());
        }
        let row = json!(mark);
        if mark.pinned || mark.struck {
            self.save_record("mapMarks", row.clone())?;
        } else {
            self.lock()?
                .execute(
                    "DELETE FROM compose_records WHERE kind='mapMarks' AND id=?1",
                    [mark.id],
                )
                .map_err(error)?;
        }
        Ok(row)
    }

    pub(super) fn save_notebook_entry(&self, payload: Value) -> Result<Value, String> {
        let Save {
            previous,
            mut content,
        } = serde_json::from_value(payload).map_err(|_| "note_input")?;
        content.validate()?;
        let (id, revision) = match previous {
            Some(v) => (
                v.id,
                v.revision
                    .checked_add(1)
                    .filter(|n| *n > 1)
                    .ok_or("note_conflict")?,
            ),
            None => (Uuid::new_v4().to_string(), 1),
        };
        let row = json!({"id":id,"revision":revision,"updatedAt":domain::now(),"content":content});
        let db = self.lock()?;
        if revision == 1 {
            db.execute(
                "INSERT INTO compose_records(kind,id,body) VALUES('notebook',?1,?2)",
                params![id, row.to_string()],
            )
            .map_err(error)?;
        } else {
            let changed = db
                .execute(
                    "UPDATE compose_records SET body=?1 WHERE kind='notebook' AND id=?2
                 AND json_extract(body,'$.revision')=?3 AND json_extract(body,'$.content.kind')=?4",
                    params![
                        row.to_string(),
                        id,
                        revision - 1,
                        row["content"]["kind"].as_str()
                    ],
                )
                .map_err(error)?;
            if changed == 0 {
                return Err("note_conflict".into());
            }
        }
        Ok(row)
    }

    pub(super) fn remove_notebook_entry(&self, payload: Value) -> Result<Value, String> {
        let version: Version = serde_json::from_value(payload).map_err(|_| "note_input")?;
        if self.lock()?.execute(
            "DELETE FROM compose_records WHERE kind='notebook' AND id=?1 AND json_extract(body,'$.revision')=?2",
            params![version.id,version.revision],
        ).map_err(error)? == 0 {
            return Err("note_conflict".into());
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn build() -> Value {
        json!({"kind":"build","race":"Terran","title":"  Marine timing ","text":"","steps":[
            {"second":285,"item":"action","count":1,"comment":"Move out"},
            {"second":22,"item":"SupplyDepot","count":1,"comment":""},
            {"second":223,"item":"Marine","count":4,"comment":"reinforce"},
            {"second":223,"item":"TerranInfantryWeaponsLevel1","count":1,"comment":""}
        ]})
    }
    #[test]
    fn notebook_survives_restart_and_stat_reset_and_rejects_stale_saves() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let original = db
            .handle("saveNotebookEntry", json!({"content":build()}))
            .unwrap();
        assert_eq!(original["content"]["title"], "Marine timing");
        let s = &original["content"]["steps"];
        assert_eq!(s[0]["second"], 22);
        assert_eq!(s[1]["item"], "Marine");
        assert_eq!(s[2]["item"], "TerranInfantryWeaponsLevel1");
        assert_eq!(s[3]["comment"], "Move out");
        let version = json!({"id":original["id"], "revision":1});
        let mut content = build();
        content["text"] = json!("Next game");
        let req = json!({"previous":version,"content":content});
        let saved = db.handle("saveNotebookEntry", req.clone()).unwrap();
        assert_eq!(saved["revision"], 2);
        assert!(db.handle("saveNotebookEntry", req).is_err());
        assert!(db.handle("removeNotebookEntry", version).is_err());
        let map = db
            .handle(
                "saveNotebookEntry",
                json!({"content":{"kind":"map","title":"Blackrock LE","text":"Третья база"}}),
            )
            .unwrap();
        db.handle("clearStats", Value::Null).unwrap();
        drop(db);
        let db = Store::open(dir.path().into()).unwrap();
        assert_eq!(
            db.handle("listNotebook", Value::Null).unwrap(),
            json!([saved, map])
        );
        db.handle(
            "removeNotebookEntry",
            json!({"id":saved["id"],"revision":2}),
        )
        .unwrap();
        assert_eq!(
            db.handle("listNotebook", Value::Null).unwrap(),
            json!([map])
        );
    }
    #[test]
    fn blank_notes_and_tables_survive_restart_and_reject_bad_grids() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let blank = json!({"kind":"note","title":"","text":""});
        let note = db
            .handle("saveNotebookEntry", json!({"content":blank}))
            .unwrap();
        assert_eq!(note["content"], blank);
        for bad in [
            json!([]),
            json!([[]]),
            json!([["one", "two"], ["one"]]),
            json!([["a".repeat(501)]]),
            json!([vec![""; 33]]),
            json!(vec![vec![""]; 201]),
            json!(vec![vec!["x".repeat(500); 32]; 9]),
        ] {
            let body = json!({"kind":"note","title":"","text":"","table":bad});
            assert!(
                db.handle("saveNotebookEntry", json!({"content":body}))
                    .is_err()
            );
        }
        let table = json!({"kind":"note","title":"","text":"  line 1\nline 2 ","table":[["","00:12"],["=A1","  03 "]]});
        let updated = db
            .handle(
                "saveNotebookEntry",
                json!({
                  "previous":{"id":note["id"],"revision":1},"content":table
                }),
            )
            .unwrap();
        assert_eq!(updated["content"], table);
        let mut timed = build();
        timed["steps"][1]["duration"] = json!(21);
        timed["steps"][1]["estimated"] = json!(true);
        let edited = db
            .handle("saveNotebookEntry", json!({"content":timed}))
            .unwrap();
        drop(db);
        let db = Store::open(dir.path().into()).unwrap();
        assert_eq!(
            db.record("notebook", note["id"].as_str().unwrap()).unwrap(),
            Some(updated)
        );
        let saved = db
            .record("notebook", edited["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(saved["content"]["steps"][0]["duration"], 21);
        assert_eq!(saved["content"]["steps"][0]["estimated"], true);
    }
    #[test]
    fn headers_follow_the_sheet_width_and_survive_reopening_a_legacy_note() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let table = json!({"kind":"note","title":"TvZ","text":"","table":[["00:16","Depot",""],["01:05","Барак",""]]});
        let note = db
            .handle("saveNotebookEntry", json!({"content":table}))
            .unwrap();
        assert_eq!(note["content"], table);
        let mut named = table.clone();
        named["headers"] = json!([" Время ", "Заказ", ""]);
        let edited = db
            .handle(
                "saveNotebookEntry",
                json!({
                    "content":named,"previous":{"id":note["id"],"revision":1}
                }),
            )
            .unwrap();
        assert_eq!(edited["content"]["headers"], json!(["Время", "Заказ", ""]));
        assert_eq!(edited["content"]["table"], table["table"]);
        drop(db);
        let db = Store::open(dir.path().into()).unwrap();
        assert_eq!(
            db.record("notebook", note["id"].as_str().unwrap()).unwrap(),
            Some(edited)
        );
        named["headers"] = json!(["", " ", ""]);
        let cleared = db
            .handle(
                "saveNotebookEntry",
                json!({
                    "content":named,"previous":{"id":note["id"],"revision":2}
                }),
            )
            .unwrap();
        assert_eq!(cleared["content"], table);
    }

    #[test]
    fn malformed_headers_do_not_create_partial_notes() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let mut note = json!({"kind":"note","title":"","text":"","headers":["Time"]});
        assert!(
            db.handle("saveNotebookEntry", json!({"content":note}))
                .is_err()
        );
        note["table"] = json!([[""]]);
        for invalid in [
            json!([]),
            json!(["one", "two"]),
            json!(["two\nlines"]),
            json!(["a".repeat(121)]),
        ] {
            note["headers"] = invalid;
            assert!(
                db.handle("saveNotebookEntry", json!({"content":note}))
                    .is_err()
            );
        }
        assert!(db.records("notebook").unwrap().is_empty());
    }

    #[test]
    fn ladder_pin_and_veto_are_independent_and_do_not_change_matches() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let m = json!({"id":"m","map":"Blackrock LE","result":"win"});
        db.save_record("matches", m.clone()).unwrap();
        let both = json!({"id":"blackrock le","pinned":true,"struck":true});
        db.handle("setMapMark", both.clone()).unwrap();
        drop(db);
        let db = Store::open(dir.path().into()).unwrap();
        assert_eq!(
            db.handle("listMapMarks", Value::Null).unwrap(),
            json!([both])
        );
        let pin = json!({"id":"blackrock le","pinned":true,"struck":false});
        db.handle("setMapMark", pin.clone()).unwrap();
        assert_eq!(db.records("mapMarks").unwrap(), vec![pin]);
        db.handle(
            "setMapMark",
            json!({"id":"blackrock le","pinned":false,"struck":false}),
        )
        .unwrap();
        assert!(db.records("mapMarks").unwrap().is_empty());
        assert_eq!(db.records("matches").unwrap(), vec![m]);
    }
    #[test]
    fn invalid_timeline_and_paths_do_not_reach_storage() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        for (field, value) in [
            ("item", json!("Zergling")),
            ("item", json!("../x.png")),
            ("second", json!(7201)),
            ("duration", json!(7201)),
            ("duration", json!(0)),
            ("count", json!(0)),
            ("second", json!(-1)),
        ] {
            let mut bad = build();
            bad["steps"][1][field] = value;
            assert!(
                db.handle("saveNotebookEntry", json!({"content":bad}))
                    .is_err()
            );
        }
        assert!(db.records("notebook").unwrap().is_empty());
    }
    #[test]
    fn editing_scoped_notes_cannot_overwrite_a_different_note() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        db.save_record("opponents",json!({"id":"p","notes":["general"],"raceProfiles":{"Terran":{"notes":["one","two","three","four","five"]}}})).unwrap();
        let input = json!({"opponentId":"p","race":"Terran","noteIndex":0,"expectedNote":"one","note":"changed"});
        let saved = db.handle("editOpponentNote", input.clone()).unwrap();
        assert_eq!(saved["opponent"]["notes"][0], "general");
        assert_eq!(
            saved["opponent"]["raceProfiles"]["Terran"]["notes"][0],
            "changed"
        );
        assert!(db.handle("editOpponentNote", input.clone()).is_err());
        assert!(db.handle("removeOpponentNote", input).is_err());
        assert!(
            db.handle(
                "addOpponentNote",
                json!({"opponentId":"p","race":"Terran","note":"overflow"})
            )
            .is_err()
        );
        assert_eq!(db.records("opponents").unwrap()[0], saved["opponent"]);
    }
}
