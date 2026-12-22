//! Measured 1v1 resource swings. Tracker scores are global, so omit a
//! window if the same samples could also cover another engagement.
use super::{clock, rows};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::ops::Bound::{Excluded, Unbounded};

pub(super) fn collect(facts: &Value, team: u64, hz: f64, selected: &[u64]) -> Vec<Value> {
    let players = rows(&facts["players"]);
    if players.len() != 2 {
        return Vec::new();
    }
    let Some(opponent) = players.iter().find(|p| p["team"] != team) else {
        return Vec::new();
    };
    let mut scores = BTreeMap::<u64, [Option<u64>; 2]>::new();
    for row in rows(&facts["resource_timeline"]) {
        let Some(tick) = row["tick"].as_u64() else {
            continue;
        };
        let side = if row["team"] == team {
            0
        } else if row["team"] == opponent["team"] {
            1
        } else {
            continue;
        };
        scores.entry(tick).or_default()[side] = row["minerals"]
            .as_u64()
            .zip(row["gas"].as_u64())
            .and_then(|(m, g)| m.checked_add(g));
    }
    let events = rows(&facts["events"]);
    let mut windows = Vec::new();
    for battle in rows(&facts["battles"]) {
        let Some(id) = battle["id"].as_u64().filter(|n| selected.contains(n)) else {
            continue;
        };
        let indices = rows(&battle["losses"]);
        if indices.len() < 2 {
            continue;
        }
        let mut ticks = indices
            .iter()
            .filter_map(|i| events.get(i.as_u64()? as usize)?["tick"].as_u64());
        let Some(first) = ticks.next() else { continue };
        let (start, end) = ticks.fold((first, first), |(s, e), t| (s.min(t), e.max(t)));
        let Some((&before, [Some(a), Some(b)])) = scores.range(..start).next_back() else {
            continue;
        };
        let Some((&after, [Some(c), Some(d)])) = scores.range((Excluded(end), Unbounded)).next()
        else {
            continue;
        };
        if (start - before) as f64 > hz * 10. || (after - end) as f64 > hz * 10. {
            continue;
        }
        // Cover only the losses in this engagement. Unselected fights on
        // other fronts must also disqualify an overlapping interval.
        if events
            .iter()
            .filter(|e| {
                e["tick"]
                    .as_u64()
                    .is_some_and(|t| (before..=after).contains(&t))
            })
            .count()
            != indices.len()
        {
            continue;
        }
        let Some((own, enemy)) = c.checked_sub(*a).zip(d.checked_sub(*b)) else {
            continue;
        };
        let Some(total) = own.checked_add(enemy).filter(|v| *v > 0) else {
            continue;
        };
        let at = |t: u64| clock(t as f64 / hz);
        windows.push((
            total,
            start,
            json!({"battle":id,"from":at(before),"to":at(after),
            "your_loss":own,"opponent_loss":enemy}),
        ));
    }
    windows.sort_by_key(|(total, _, _)| std::cmp::Reverse(*total));
    windows.truncate(6);
    windows.sort_by_key(|(_, t, _)| *t);
    windows.into_iter().map(|(_, _, v)| v).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn duel() -> Value {
        json!({"players":[{"team":0},{"team":1}],
            "events":[{"tick":2020},{"tick":2120},{"tick":2340}],
            "battles":[{"id":4,"losses":[0,1]},{"id":5,"losses":[2]}],
            "resource_timeline":[
                {"tick":2000,"team":0,"minerals":100,"gas":0},{"tick":2000,"team":1,"minerals":0,"gas":0},
                {"tick":2140,"team":0,"minerals":550,"gas":50},{"tick":2140,"team":1,"minerals":125,"gas":50}
            ]
        })
    }

    #[test]
    fn compares_deltas_at_shared_samples_from_the_selected_perspective() {
        let game = duel();
        assert_eq!(
            collect(&game, 0, 10., &[4]),
            vec![json!({"battle":4,"from":"3:20","to":"3:34","your_loss":500,"opponent_loss":175})]
        );
        assert_eq!(collect(&game, 1, 10., &[4])[0]["your_loss"], 175);
        assert!(collect(&game, 0, 10., &[5]).is_empty());
    }
    #[test]
    fn skips_parallel_fronts_missing_or_stale_samples_negative_deltas_and_teams() {
        for (path, value) in [
            ("/events/2/tick", json!(2110)),
            ("/events/1/tick", json!(2030)),
            ("/resource_timeline/0/tick", json!(1999)),
            ("/resource_timeline/2/minerals", json!(15)),
            ("/resource_timeline/3/gas", Value::Null),
            (
                "/players",
                json!([{"team":0},{"team":0},{"team":1},{"team":1}]),
            ),
        ] {
            let mut game = duel();
            *game.pointer_mut(path).unwrap() = value;
            assert!(collect(&game, 0, 10., &[4]).is_empty(), "{path}");
        }
    }
}
