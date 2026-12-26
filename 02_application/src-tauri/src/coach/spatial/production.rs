//! Aggregate the optional, locally observed production queue. Only the union
//! of time spans is sent. No individual order, custom name or tag leaves here.
use super::{clock, rows};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::LazyLock;

// Membership only. Do not apply a current price or supply to older games.
static FIELD_UNITS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../resources/sc2-army.json"))
        .expect("bundled army list")
});

#[derive(Deserialize)]
struct Order<'a> {
    pid: u64,
    start: u32,
    end: u32,
    queued: bool,
    kind: &'a str,
    name: &'a str,
    #[serde(default)]
    samples: Vec<u32>,
}

// The recorder stores changes in thousandths. A long interval with negligible
// progress brackets a stall, not necessarily a cancellation or a lost SCV.
fn stalled_cc(order: &Order<'_>, hz: f64) -> Option<Value> {
    let (observations, tail) = order.samples.as_chunks::<2>();
    if order.kind != "building"
        || order.name != "CommandCenter"
        || order.queued
        || !tail.is_empty()
        || observations.len() < 3
        || order.start as f64 > 360. * hz
    {
        return None;
    }
    let mut previous = None;
    let mut stall = None;
    let mut span = 0;
    for &[t, v] in observations {
        if !(order.start..order.end).contains(&t) || v > 1000 {
            return None;
        }
        if let Some((at, before)) = previous {
            if t <= at || v < before {
                return None;
            }
            if before > 0
                && before < 995
                && v - before <= 10
                && (t - at) as f64 >= 5. * hz
                && t - at > span
            {
                stall = Some((at, t));
                span = t - at;
            }
        }
        previous = Some((t, v));
    }
    let (a, b) = stall?;
    let stamp = |t: u32| clock(t as f64 / hz);
    Some(json!({"started":stamp(order.start),"from":stamp(a),"through":stamp(b)}))
}

// Adjacent or overlapping orders across ALL producers constitute one span.
// Do not infer idle capacity from the first/last order or from queue depth.
fn active(mut spans: Vec<(u32, u32)>, through: u32, hz: f64) -> Option<Value> {
    spans.sort_unstable();
    let &(first, mut end) = spans.first()?;
    let mut total = end - first;
    let mut widest = (0, 0);
    for &(a, b) in spans.iter().skip(1) {
        if a > end && a - end > widest.1 - widest.0 {
            widest = (end, a);
        }
        total += b.saturating_sub(end.max(a));
        end = end.max(b);
    }
    let stamp = |t: u32| clock(t as f64 / hz);
    let mut data = json!({"checked_through":stamp(through),"first_active":stamp(first),
        "seconds_with_any_active":(total as f64/hz).round() as u64});
    if (widest.1 - widest.0) as f64 >= 8. * hz {
        data["longest_internal_gap"] = json!([stamp(widest.0), stamp(widest.1)]);
    }
    Some(data)
}

pub(super) fn summarize(
    data: &[u8],
    facts: &Value,
    team: u64,
    last: u32,
    hz: f64,
) -> Option<Value> {
    let [a, b] = rows(&facts["players"]) else {
        return None;
    };
    if a["team"] == b["team"] || a["pid"] == b["pid"] {
        return None;
    }
    let orders: Vec<Order<'_>> = serde_json::from_slice(data).ok()?;
    if orders.len() > 20000
        || orders
            .iter()
            .any(|o| o.start >= o.end || o.end > last.saturating_add(1) || o.name.len() > 96)
    {
        return None;
    }
    let mut out = json!({});
    for side in [a, b] {
        let role = if side["team"] == team {
            "you"
        } else {
            "opponent"
        };
        let pid = side["pid"].as_u64()?;
        let worker = match side["race"].as_str()? {
            "Terran" => "SCV",
            "Zerg" => "Drone",
            "Protoss" => "Probe",
            _ => return None,
        };
        if worker == "SCV"
            && let Some(data) = orders
                .iter()
                .filter(|o| o.pid == pid)
                .find_map(|o| stalled_cc(o, hz))
        {
            out[role]["cc_progress_stall"] = data;
        }
        for (key, till) in [("workers", 360.), ("army", 480.)] {
            let through = last.min((hz * till).round() as u32);
            let spans = orders
                .iter()
                .filter(|o| o.pid == pid && !o.queued && o.kind == "unit" && o.start < through)
                .filter(|o| {
                    if key == "workers" {
                        o.name == worker
                    } else {
                        FIELD_UNITS["units"].get(o.name).is_some()
                    }
                })
                .map(|o| (o.start, o.end.min(through)))
                .collect();
            if let Some(record) = active(spans, through, hz) {
                out[role][key] = record;
            }
        }
    }
    (!out.as_object()?.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn measure(payload: &[u8]) -> Option<Value> {
        summarize(
            payload,
            &json!({"players":[{"team":0,"pid":1,"race":"Terran"},{"team":1,"pid":2,"race":"Zerg"}]}),
            0,
            600,
            1.,
        )
    }
    #[test]
    fn sums_overlaps_once_ignores_waiting_workers_and_reports_only_internal_breaks() {
        let inputs = [
            (1, 5, 20, "SCV", false),
            (1, 15, 28, "SCV", false),
            (1, 15, 18, "SCV", false),
            (1, 28, 40, "SCV", true),
            (1, 40, 52, "SCV", false),
            (1, 345, 368, "Marine", false),
            (1, 365, 520, "SiegeTank", false),
            (1, 1, 599, "UserString", false),
            (2, 20, 45, "Overlord", false),
            (2, 1, 15, "Drone", false),
            (2, 2, 20, "Zergling", false),
        ];
        let bytes = serde_json::to_vec(&inputs.map(|(pid, start, end, name, queued)| {
            json!({
                "pid":pid,"start":start,"end":end,"name":name,"kind":"unit","queued":queued
            })
        }))
        .unwrap();
        let data = measure(&bytes).unwrap();
        assert_eq!(data["you"]["workers"]["seconds_with_any_active"], 35);
        assert_eq!(
            data["you"]["workers"]["longest_internal_gap"],
            json!(["0:28", "0:40"])
        );
        assert_eq!(data["you"]["army"]["seconds_with_any_active"], 135);
        assert_eq!(data["opponent"]["army"]["seconds_with_any_active"], 18);
        assert_eq!(data["opponent"]["workers"]["seconds_with_any_active"], 14);
        assert!(
            data["opponent"]["workers"]
                .get("longest_internal_gap")
                .is_none()
        );
        assert!(!data.to_string().contains("UserString"));
        assert!(!data.to_string().contains("pid"));
    }
    #[test]
    fn cc_pause_requires_little_progress_between_valid_samples_of_the_same_site() {
        let measure_cc = |samples: Vec<u32>| {
            measure(&serde_json::to_vec(&json!([
            {"start":106,"end":190,"pid":1,"name":"CommandCenter","kind":"building","queued":false,"samples":samples}
        ])).unwrap())
        };
        let d = measure_cc(vec![106, 0, 157, 718, 170, 719, 189, 982]).unwrap();
        assert_eq!(
            d["you"]["cc_progress_stall"],
            json!({"started":"1:46","from":"2:37","through":"2:50"})
        );
        for seq in [
            vec![106, 0, 157, 718, 170, 935],
            vec![106, 0, 157, 718, 148, 719],
            vec![106, 0, 157, 718, 170, 719, 188],
            vec![106, 0, 157, 718, 192, 719],
        ] {
            assert!(measure_cc(seq).is_none());
        }
    }

    #[test]
    fn omit_unsupported_or_corrupt_tails_instead_of_grading_an_empty_queue() {
        for value in [
            json!([]),
            json!([null]),
            json!([{"pid":1,"name":"SCV","kind":"unit","queued":false,"start":4,"end":602}]),
        ] {
            assert!(measure(&serde_json::to_vec(&value).unwrap()).is_none());
        }
    }
}
