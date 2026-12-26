//! Spending at a given amount of supply. These are measurements from tracker
//! snapshots, not orders or an exact log of queue idle time.
use super::{Samples, clock, supply};
use serde_json::{Value, json};
const SCALE: u64 = 4096;
const MAX: u64 = 200 * SCALE;
const NEAR: u64 = 190 * SCALE;

#[derive(Default)]
struct Flow {
    seconds: f64,
    income: [f64; 2],
    outflow: [f64; 2],
}

impl Flow {
    fn observe(&mut self, before: &Value, after: &Value, seconds: f64) {
        let (Some(a), Some(b), Some(rate)) = (
            bank(before),
            bank(after),
            pair(after, "mineral_rate", "gas_rate"),
        ) else {
            return;
        };
        self.seconds += seconds;
        for i in 0..2 {
            let income = rate[i] as f64 * seconds / 60.;
            self.income[i] += income;
            self.outflow[i] += income + a[i] as f64 - b[i] as f64;
        }
    }

    fn result(&self) -> Option<Value> {
        (self.seconds >= 20.).then(|| {
            json!({
                "sampled_s":self.seconds.round() as u64,
                "est_income_mg": self.income.map(|v|v.round() as i64),
                "est_net_spent_mg": self.outflow.map(|v|v.round() as i64)
            })
        })
    }
}

fn pair(s: &Value, a: &str, b: &str) -> Option<[u64; 2]> {
    Some([s[a].as_u64()?, s[b].as_u64()?])
}

fn bank(s: &Value) -> Option<[u64; 2]> {
    pair(s, "minerals", "gas")
}

#[derive(Default)]
struct Window {
    start: u64,
    last: u64,
    min_minerals: u64,
    samples: usize,
}
impl Window {
    fn add(&mut self, tick: u64, m: u64) {
        if self.samples == 0 {
            self.start = tick;
            self.min_minerals = m;
        }
        self.samples += 1;
        self.last = tick;
        self.min_minerals = self.min_minerals.min(m);
    }
    fn span(&self) -> u64 {
        self.last - self.start
    }
}

/// Distinguish the ability to spend from saving while maxed. Report actual
/// coverage, not an extrapolation from early snapshots to the end of the game.
pub(super) fn measure(samples: &Samples, hz: f64, end: u64) -> Option<Value> {
    if !hz.is_finite() || hz <= 0. {
        return None;
    }
    let stamp = |t: u64| clock(t as f64 / hz);
    let mut previous: Option<(u64, &Value)> = None;
    let mut first_max = None;
    let mut tracking_max = false;
    let mut tracking_drop = false;
    let mut low = None;
    let mut rebound = None;
    let mut peak = 0;
    let mut supply_samples = 0;
    let mut full_samples = 0;
    let mut near_samples = 0;
    let mut full_span = 0.;
    let mut covered = 0.;
    let mut room = Flow::default();
    let mut at_max = Flow::default();
    let mut phases: [Flow; 4] = Default::default();
    let mut best = Window::default();
    let mut run = Window::default();
    for (&t, &row) in samples.range(..=end) {
        let prev = previous
            .replace((t, row))
            .filter(|(tick, _)| (t - *tick) as f64 <= hz * 12.);
        if let Some((tick, prior)) = prev {
            let seconds = (t - tick) as f64 / hz;
            // Each interval belongs to its ending sample. Missing observations
            // produce no income or spending claims.
            let phase = match t as f64 / hz {
                s if s <= 240. => 0,
                s if s <= 480. => 1,
                s if s <= 720. => 2,
                _ => 3,
            };
            phases[phase].observe(prior, row, seconds);
        }
        // A missing span breaks the time-to-remake measurement. Retain a
        // previous drop as an observation but don't bridge it to a new army.
        if prev.is_none() || supply(row).is_none() {
            tracking_max = false;
            tracking_drop = false;
            run = Window::default();
        }
        let Some((used, cap)) = supply(row) else {
            continue;
        };
        peak = peak.max(used);
        supply_samples += 1;
        if used >= MAX {
            first_max.get_or_insert(t);
            tracking_max = true;
            full_samples += 1;
        } else if used >= NEAR {
            near_samples += 1;
        }
        if tracking_max && low.is_none() && used <= 180 * SCALE {
            low = Some((t, used, bank(row)));
            tracking_drop = true;
        }
        if tracking_drop && used >= NEAR {
            rebound.get_or_insert(t);
        }
        if let Some((tick, prior)) = prev
            && let Some((was, limit)) = supply(prior)
        {
            let dt = (t - tick) as f64 / hz;
            covered += dt;
            if used >= MAX && was >= MAX {
                full_span += dt;
                at_max.observe(prior, row, dt);
            } else if used < NEAR && was < NEAR && cap > used && limit > was {
                room.observe(prior, row, dt);
            }
        }
        // A flag for review, not a mistake. Require repeated substantial bank
        // samples relative to current income, with supply room left.
        if used < NEAR
            && used < cap
            && let (Some(m), Some(rate)) = (row["minerals"].as_u64(), row["mineral_rate"].as_u64())
            && rate > 0
            && m >= 400
            && m.saturating_mul(3) >= rate
        {
            run.add(t, m);
            if run.samples >= 3 && run.span() > best.span() && (run.span() as f64) >= hz * 20. {
                best = Window {
                    start: run.start,
                    last: run.last,
                    min_minerals: run.min_minerals,
                    samples: run.samples,
                };
            }
        } else {
            run = Window::default();
        }
    }
    if supply_samples < 2 || covered < 1. {
        return None;
    }
    let mut data = json!({"coverage_s":covered.round() as u64,"peak_used":peak as f64/SCALE as f64,
        "samples":supply_samples,"used_190_to_199_samples":near_samples,"used_200_plus_samples":full_samples,
        "approx_at_200_s":full_span.round() as u64});
    if let Some(t) = first_max {
        data["first_used_200"] = json!(stamp(t));
    }
    if let Some((t, used, bank)) = low {
        data["first_drop_after_max"] = json!({"at":stamp(t),"used":used as f64/SCALE as f64,
            "bank_mg":bank,"back_to_190":rebound.map(stamp)});
    }
    for (key, flow) in [("room_below_190", room), ("maxed", at_max)] {
        if let Some(info) = flow.result() {
            data[key] = info;
        }
    }
    if best.samples > 0 {
        data["check_bank_with_room"] = json!({"from":stamp(best.start),"through":stamp(best.last),
            "min_minerals":best.min_minerals,"samples":best.samples});
    }
    for (key, flow) in ["to_4m", "4_to_8m", "8_to_12m", "after_12m"]
        .into_iter()
        .zip(phases)
    {
        if let Some(info) = flow.result() {
            data["phases"][key] = info;
        }
    }
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(at: u64, used: u64, cap: u64, m: u64) -> Value {
        json!({"tick":at,"cap":cap*SCALE,"used":used*SCALE,"minerals":m,"gas":100,"mineral_rate":1200,"gas_rate":600})
    }
    fn check(list: &[Value]) -> Option<Value> {
        let map = list
            .iter()
            .map(|s| (s["tick"].as_u64().unwrap(), s))
            .collect();
        measure(&map, 1., 3000)
    }
    #[test]
    fn separates_open_supply_ordinary_blocks_legal_cap_and_remax() {
        let data = check(&[
            row(0, 125, 200, 600),
            row(10, 130, 200, 850),
            row(20, 140, 200, 900),
            row(30, 150, 150, 3000),
            row(40, 199, 200, 3400),
            row(50, 200, 208, 3700),
            row(60, 200, 200, 4000),
            row(70, 200, 200, 4300),
            row(80, 167, 200, 2700),
            row(90, 190, 200, 650),
        ])
        .unwrap();
        assert_eq!(data["coverage_s"], 90);
        assert_eq!(data["approx_at_200_s"], 20);
        assert_eq!(data["first_used_200"], "0:50");
        assert_eq!(data["used_190_to_199_samples"], 2);
        assert_eq!(data["first_drop_after_max"]["back_to_190"], "1:30");
        assert_eq!(data["first_drop_after_max"]["at"], "1:20");
        assert_eq!(data["room_below_190"]["sampled_s"], 20);
        assert_eq!(data["room_below_190"]["est_income_mg"], json!([400, 200]));
        assert_eq!(
            data["room_below_190"]["est_net_spent_mg"],
            json!([100, 200])
        );
        assert_eq!(data["check_bank_with_room"]["through"], "0:20");
    }
    #[test]
    fn no_float_warning_from_a_full_bank_while_maxed_or_blocked() {
        for n in [140, 200] {
            let data =
                check(&[row(0, n, n, 400), row(10, n, n, 800), row(20, n, n, 1200)]).unwrap();
            assert!(data["room_below_190"].is_null());
            assert!(data["check_bank_with_room"].is_null());
            assert_eq!(data["first_used_200"].is_null(), n != 200);
        }
    }
    #[test]
    fn rejects_missing_gaps_and_never_charges_the_rest_of_a_long_game() {
        assert!(check(&[row(0, 200, 200, 0), row(200, 200, 200, 0)]).is_none());
        let mut missing = row(10, 200, 200, 50);
        missing["gas"] = Value::Null;
        let data = check(&[
            row(0, 200, 200, 0),
            missing,
            row(20, 200, 200, 100),
            row(2300, 160, 200, 800),
        ])
        .unwrap();
        assert_eq!(data["coverage_s"], 20);
        assert!(data["maxed"].is_null());
        assert!(data["phases"].is_null());
        assert!(data["first_drop_after_max"].is_null());
    }

    #[test]
    fn remax_does_not_span_a_missing_observation() {
        for gap in [json!({"tick":20}), row(60, 170, 200, 400)] {
            let data = check(&[
                row(0, 200, 200, 400),
                row(10, 160, 200, 800),
                gap,
                row(30, 190, 200, 0),
            ])
            .unwrap();
            assert_eq!(data["first_drop_after_max"]["at"], "0:10");
            assert!(data["first_drop_after_max"]["back_to_190"].is_null());
        }
    }
}
