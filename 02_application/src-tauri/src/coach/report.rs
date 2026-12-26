//! The replay fixes the timeline and which sections exist before a model
//! is contacted. Only newly generated reports pass through this parser.
//! Older reviews continue to be read as stored.
use super::{INVALID, Review, bounded, clock, evidence, rows};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const AREAS: [&str; 5] = ["workers", "production", "bases", "supply", "spending"];
const GRADES: [&str; 4] = ["improve", "sound", "strong", "unknown"];
const SIGNALS: [&str; 3] = ["fix", "keep", "context"];
const STATES: [&str; 5] = ["critical", "behind", "contested", "ahead", "unclear"];
const MAX_STAMPS: usize = 180;

fn anchors(value: &Value, end: u64, stamps: &mut BTreeSet<u64>) {
    match value {
        Value::Array(values) => values.iter().for_each(|v| anchors(v, end, stamps)),
        Value::Object(object) => object.values().for_each(|v| anchors(v, end, stamps)),
        Value::String(s) if (4..=8).contains(&s.len()) && s.contains(':') => {
            if let Some(t) = evidence::seconds(value)
                && t <= end
                && *s == clock(t as f64)
            {
                stamps.insert(t);
            }
        }
        _ => {}
    }
}

// Read only local, anonymized observations. Preserve significant moments even
// in a long game and spread any remaining slots across all phases.
pub(super) fn timeline(input: &Value, end: f64) -> Vec<String> {
    let end = end.round() as u64;
    let mut keep = BTreeSet::from([0]);
    for v in [
        &input["opening_incidents"],
        &input["position_summary"]["expansion_defense"],
        &input["position_summary"]["production_windows"],
        &input["comparison"]["at"],
        &input["comparison"]["sustained_deficit"],
        &input["selected_engagements"],
        &input["comparison"]["you"]["spending"],
    ] {
        anchors(v, end, &mut keep);
    }
    let mut pool = BTreeSet::new();
    for key in [
        "comparison",
        "your_timing",
        "opponent_timing",
        "position_summary",
        "your_economy",
    ] {
        anchors(&input[key], end, &mut pool);
    }
    let other: Vec<_> = pool.difference(&keep).copied().collect();
    let n = other.len().min(MAX_STAMPS.saturating_sub(keep.len()));
    for i in 0..n {
        keep.insert(other[i * other.len() / n]);
    }
    keep.into_iter()
        .take(MAX_STAMPS)
        .map(|t| clock(t as f64))
        .collect()
}

pub(super) fn schema(
    times: &[String],
    references: &[u64],
    lost: bool,
    build_times: &[String],
) -> Value {
    let area = json!({"type":"object","additionalProperties":false,
    "required":["grade","note"],"properties":{
        "grade":{"type":"string","enum":GRADES},"note":{"type":"string"}
    }});
    let mut result = json!({"type":"object","additionalProperties":false,
    "required":["summary","drill","advice","macro","optimization"],
    "properties":{
        "summary":{"type":"string"},"drill":{"type":"string"},
        "optimization":super::build_order::schema(build_times),
        "advice":{"type":"array","minItems":1,"maxItems":5,
            "items":{"type":"object","additionalProperties":false,
                "required":["at","battle","signal","play","why","tip"],"properties":{
                    "at":{"type":"string","enum":times},
                    "battle":{"type":"integer","enum":references},
                    "signal":{"type":"string","enum":SIGNALS},
                    "play":{"type":"string"},"why":{"type":"string"},"tip":{"type":"string"}
                }}},
        "macro":{"type":"object","additionalProperties":false,
            "required":AREAS,"properties":AREAS.into_iter().map(|area_name|(area_name.to_owned(),area.clone())).collect::<serde_json::Map<_,_>>()}
    }});
    if lost {
        result["required"]
            .as_array_mut()
            .unwrap()
            .push(json!("outlook"));
        result["properties"]["outlook"] = json!({"type":"object","additionalProperties":false,
        "required":["state","at","verdict","hold","risk"],
        "properties":{
            "state":{"type":"string","enum":STATES},
            "at":{"type":"string","enum":times},
            "verdict":{"type":"string"},"hold":{"type":["string","null"]},"risk":{"type":["string","null"]}
        }});
    }
    result
}

fn allowed<'a>(v: &'a Value, options: &[&str]) -> Result<&'a str, String> {
    v.as_str()
        .filter(|s| options.contains(s))
        .ok_or_else(|| INVALID.to_owned())
}

pub(super) fn parse(reply: &Value, review: &Review) -> Result<Value, String> {
    let time = |v: &Value| {
        review
            .times
            .iter()
            .find(|t| Some(t.as_str()) == v.as_str())
            .ok_or(INVALID)
    };
    let mut report = json!({
        "summary":bounded(&reply["summary"],1000)?,
        "drill":bounded(&reply["drill"],700)?,
    });
    let items = rows(&reply["advice"]);
    if items.is_empty() || items.len() > 5 {
        return Err(INVALID.into());
    }
    let mut advice = Vec::new();
    for item in items {
        let n = item["battle"]
            .as_u64()
            .filter(|n| review.references.contains(n))
            .ok_or(INVALID)?;
        let at = time(&item["at"])?;
        // An optional fight link must refer to the highlighted instant. Keep
        // the valid time jump alone if a provider paired it with another fight.
        let battle = review
            .fights
            .iter()
            .find(|(id, from, to)| {
                *id == n
                    && evidence::seconds(&item["at"]).is_some_and(|t| (*from..=*to).contains(&t))
            })
            .map_or(0, |x| x.0);
        advice.push(json!({"at":at,"battle":battle, "signal":allowed(&item["signal"],&SIGNALS)?,
            "play":bounded(&item["play"],700)?,"why":bounded(&item["why"],700)?,"tip":bounded(&item["tip"],700)?}));
    }
    advice.sort_by_key(|item| evidence::seconds(&item["at"]));
    report["advice"] = Value::Array(advice);
    for key in AREAS {
        let item = &reply["macro"][key];
        report["macro"][key] =
            json!({"grade":allowed(&item["grade"],&GRADES)?,"note":bounded(&item["note"],700)?});
    }
    if review.lost {
        let outlook = &reply["outlook"];
        let mut detail = json!({"state":allowed(&outlook["state"],&STATES)?,
            "at":time(&outlook["at"])?,"verdict":bounded(&outlook["verdict"],1000)?});
        for key in ["hold", "risk"] {
            detail[key] = match outlook.get(key) {
                Some(Value::Null) => Value::Null,
                Some(v) => json!(bounded(v, 1000)?),
                None => return Err(INVALID.into()),
            };
        }
        report["outlook"] = detail;
    }
    Ok(report)
}
