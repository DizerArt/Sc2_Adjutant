//! Optional local measurements. No map coordinates, unit tags, source names,
//! individual trajectories or user text are serialized for the API.
use super::{clock, evidence, kind, rows};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

mod expansion;
mod production;

pub(super) const GUIDANCE: &str = "
If present, production_windows comes from observed SC2 orders. seconds_with_any_active measures time with at least one active order of this kind across all producers in the stated early window. longest_internal_gap is the longest pause between such intervals of at least eight seconds. Excludes waiting orders. This is neither per-building utilization nor lost production. Compare with arrivals, Orbital morphs, Zerg larva cycles, investment in tech and pressure. Ignore a missing category.
cc_progress_stall brackets 5+ seconds of at most one percentage point of progress on the same Command Center. Compare started with opening_incidents. State the actual delay and whether fighting or a nearby worker loss coincided with it. Never assume every worker near a site was its builder.
expansion_defense samples the first nearby combat units at an unfinished first expansion. earlier_pair_within_8 means the same attacker and a now distant defender passed within eight map units of each other in the previous 35 seconds. If present, assess the missed interception, site protection and follow-up. Proximity alone cannot establish vision or targeting.
position_summary measures estimated team coverage, never proof of a player's knowledge, clicks or intent. Town hall sightings are geometric (range to centre, no terrain, scans or spells). Small-group windows count possible observation by 1–3 mobile units, may include harass, and merge gaps of up to 10 seconds. A missing sighting does not prove a lack of scouting. Times are sampled and rounded. at_site_from is first sampled ground placement by minerals including construction. In fights compare field units within 14 cells of the loss centre. Align nearby_counts with the three supplied times around the first loss. approached and moved_away count units present in the middle snapshot that moved at least 4 cells toward the centre since the first or away by the third, respectively. These are local counts including support, not combat value or proof they attacked. Approach and withdrawal counts indicate net displacement, not path or orders. Compare control cautiously to actual losses, reinforcement and timings. In team games these figures include teammates.
";

const HIDDEN: u16 = u16::MAX;
const MAX_POINTS: usize = 16 * 1024 * 1024;
type Point = (f32, f32);
fn distance2(a: Point, b: Point) -> f32 {
    (a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)
}

#[derive(Clone, Copy)]
struct Sample {
    tick: u32,
    x: u16,
    y: u16,
}

struct Tracks<'a> {
    orders: &'a [u8],
    last: u32,
    paths: HashMap<u32, Vec<Sample>>,
}

impl<'a> Tracks<'a> {
    // Matches motion/tracks.rs and renderer/analysis/positions.ts. A jump in
    // loop number is valid only for a stationary run or a hidden unit,
    // e.g. a Marine reappearing after a long flight in a Medivac.
    fn decode(mut data: &'a [u8], duration: u32) -> Option<Self> {
        fn word(data: &mut &[u8]) -> Option<u32> {
            let bytes = data.split_off(..4)?;
            Some(u32::from_le_bytes(bytes.try_into().ok()?))
        }
        if data.len() > 64 * 1024 * 1024 || data.get(..4)? != b"POS2" {
            return None;
        }
        data = &data[4..];
        if word(&mut data)? != duration {
            return None;
        }
        let last = word(&mut data)?.checked_sub(1)?;
        let count = word(&mut data)?;
        if last > duration
            || duration - last > (duration / 20).clamp(4, 224)
            || !(1..=100_000).contains(&count)
        {
            return None;
        }
        let mut paths = HashMap::with_capacity(count as usize);
        let mut total = 0usize;
        for _ in 0..count {
            let tag = word(&mut data)?;
            let n = word(&mut data)? as usize;
            total = total.checked_add(n)?;
            if n == 0 || n > last as usize + 1 || total > MAX_POINTS || 6 + n * 3 > data.len() {
                return None;
            }
            let mut path = Vec::with_capacity(n);
            let mut prev = Sample {
                tick: 0,
                x: HIDDEN,
                y: HIDDEN,
            };
            for j in 0..n {
                let d = *data.split_off_first()?;
                let (tick, x, y) = if d == 0 {
                    let t = word(&mut data)?;
                    let xy = word(&mut data)?;
                    (t, xy as u16, (xy >> 16) as u16)
                } else {
                    if prev.x == HIDDEN {
                        return None;
                    }
                    let dx = *data.split_off_first()? as i8;
                    let dy = *data.split_off_first()? as i8;
                    let x = prev.x.checked_add_signed(i16::from(dx))?;
                    let y = prev.y.checked_add_signed(i16::from(dy))?;
                    if x == HIDDEN || y == HIDDEN {
                        return None;
                    }
                    (prev.tick.checked_add(d as u32)?, x, y)
                };
                if tick > last
                    || (x == HIDDEN) != (y == HIDDEN)
                    || (j > 0
                        && (tick <= prev.tick
                            || (prev.x != HIDDEN
                                && tick - prev.tick > 1
                                && (x, y) != (prev.x, prev.y))))
                {
                    return None;
                }
                prev = Sample { tick, x, y };
                path.push(prev);
            }
            if paths.insert(tag, path).is_some() {
                return None;
            }
        }
        // Only a supported local extension may be interpreted. The raw queue
        // is never serialized as part of the review.
        if !data.is_empty() {
            let len = u32::from_le_bytes(data.get(4..8)?.try_into().ok()?) as usize;
            if data.get(..4)? != b"ORD1" || len > 4 * 1024 * 1024 || len + 8 != data.len() {
                return None;
            }
        }
        Some(Self {
            last,
            paths,
            orders: data.get(8..).unwrap_or_default(),
        })
    }

    fn at(&self, tag: u32, tick: u32) -> Option<Point> {
        let path = self.paths.get(&tag)?;
        if tick > path.last()?.tick {
            return None;
        }
        let i = path.partition_point(|s| s.tick <= tick);
        let s = path.get(i.checked_sub(1)?)?;
        (s.x != HIDDEN).then_some((s.x as f32 / 128., s.y as f32 / 128.))
    }
}

static SIGHT: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../resources/sc2-vision.json"))
        .expect("bundled vision data")
});

#[derive(Clone, Copy)]
struct Kind {
    owner: Option<u64>,
    side: usize, // 0 = selected team, 1 = opposing team
    name: &'static str,
    ready: bool,
    mobile: bool,
    field: bool,
    hallucination: bool,
    range2: f32,
}

impl Kind {
    fn new(e: &Value, team: u64) -> Option<Self> {
        let name = kind(e);
        if matches!(e["kind"].as_str(), Some("retire" | "death")) || name == "Other" {
            return None;
        }
        let side = usize::from(e["team"].as_u64()? != team);
        let building = e["category"] == "building";
        let ready = e["ready"] == true;
        let radius = if ready {
            SIGHT["sight"][name]
                .as_f64()
                .or_else(|| SIGHT["fallback"][e["category"].as_str()?].as_f64())?
        } else if building {
            SIGHT["construction"].as_f64()?
        } else {
            return None;
        };
        Some(Self {
            owner: e["owner_pid"].as_u64(),
            side,
            name,
            ready,
            mobile: !building || name.ends_with("Flying") || name.ends_with("Uprooted"),
            field: evidence::field_unit(e).is_some(),
            hallucination: e["hallucination"] == true,
            range2: (radius as f32).powi(2),
        })
    }
    fn hall(self) -> bool {
        matches!(
            self.name,
            "Hatchery"
                | "Lair"
                | "Hive"
                | "Nexus"
                | "CommandCenter"
                | "PlanetaryFortress"
                | "OrbitalCommand"
        )
    }
    fn tech(self) -> bool {
        matches!(
            self.name,
            "BanelingNest"
                | "Spire"
                | "GreaterSpire"
                | "RoachWarren"
                | "HydraliskDen"
                | "LurkerDenMP"
                | "Lair"
                | "Hive"
                | "InfestationPit"
                | "UltraliskCavern"
                | "Stargate"
                | "FleetBeacon"
                | "TemplarArchive"
                | "DarkShrine"
                | "TwilightCouncil"
                | "RoboticsFacility"
                | "RoboticsBay"
                | "Factory"
                | "Starport"
                | "GhostAcademy"
                | "FusionCore"
                | "Armory"
        )
    }
}

#[derive(Clone, Copy)]
struct Unit {
    tag: u32,
    kind: Kind,
    pos: Point,
}

fn point(v: &Value) -> Option<Point> {
    Some((v["x"].as_f64()? as f32, v["y"].as_f64()? as f32))
}

#[derive(Default)]
struct Recon {
    halls: Vec<Site>,
    tech: BTreeMap<&'static str, String>,
    building_at_sight: BTreeMap<u32, &'static str>,
    small_windows: Vec<(u32, u32)>,
}
struct Sighting {
    second: u32,
    source: &'static str,
    hallucination: bool,
    under_construction: bool,
}
struct Site {
    tag: u32,
    nearby_since: u32,
    first: Option<Sighting>,
}

impl Recon {
    fn observe(
        &mut self,
        sec: u32,
        side: usize,
        units: &[Unit],
        minerals: &[Point],
        budget: &mut usize,
    ) -> Option<()> {
        let mut small = false;
        for target in units
            .iter()
            .filter(|u| u.kind.side != side && !u.kind.mobile)
        {
            let tech = target.kind.tech() && !self.tech.contains_key(target.kind.name);
            let hall = target.kind.hall()
                && (minerals.is_empty()
                    || minerals
                        .iter()
                        .filter(|m| distance2(**m, target.pos) <= 11. * 11.)
                        .take(4)
                        .count()
                        >= 4);
            if !hall && !tech {
                continue;
            }
            *budget = budget.checked_sub(units.len())?;
            let mut spotter = None;
            let mut mobile = 0;
            for u in units {
                if u.kind.side == side
                    && u.kind.range2 > 0.
                    && distance2(u.pos, target.pos) <= u.kind.range2
                {
                    if spotter.is_none() {
                        spotter = Some(u.kind);
                    }
                    if u.kind.mobile {
                        mobile += 1;
                    }
                }
            }
            if tech && spotter.is_some() && self.tech.len() < 10 {
                self.tech.insert(target.kind.name, clock(sec as f64));
                if !target.kind.ready {
                    self.building_at_sight.insert(target.tag, target.kind.name);
                }
            }
            if !hall {
                continue;
            }
            small |= (1..=3).contains(&mobile);
            let first = spotter.map(|observer| Sighting {
                second: sec,
                source: observer.name,
                hallucination: observer.hallucination,
                under_construction: !target.kind.ready,
            });
            if let Some(site) = self.halls.iter_mut().find(|h| h.tag == target.tag) {
                if site.first.is_none() {
                    site.first = first;
                }
            } else if self.halls.len() < 6 {
                self.halls.push(Site {
                    tag: target.tag,
                    nearby_since: sec,
                    first,
                });
            }
        }
        // One prolonged observation is not a series of fresh scouting trips.
        if small {
            if let Some((_, end)) = self.small_windows.last_mut()
                && sec.saturating_sub(*end) <= 10
            {
                *end = sec;
            } else {
                self.small_windows.push((sec, sec));
            }
        }
        Some(())
    }

    fn result(self, facts: &Value, hz: f64) -> Value {
        let windows = self
            .small_windows
            .iter()
            .take(7)
            .map(|(a, b)| [clock(*a as f64), clock(*b as f64)])
            .collect::<Vec<_>>();
        let halls = self.halls.into_iter().map(|h| {
            let mut row = json!({"at_site_from":clock(h.nearby_since as f64),"possible_first_sight":Value::Null});
            if let Some(first) = h.first {
                row["possible_first_sight"] = json!(clock(first.second as f64));
                row["source"] = json!(first.source);
                row["under_construction"] = json!(first.under_construction);
                if first.hallucination {
                    row["source_hallucination"] = json!(true);
                }
            }
            row
        }).collect::<Vec<_>>();
        let mut report = json!({"enemy_halls":halls,"tech_possible_first_sight":self.tech,
            "small_group_windows":self.small_windows.len(), "first_windows":windows});
        // A first sighting may concern a different site than the first
        // completed structure of that type. Keep tags inside this join.
        if !self.building_at_sight.is_empty() {
            let mut sites = json!({});
            for name in self.building_at_sight.values() {
                sites[*name] = json!({});
            }
            for event in rows(&facts["story"]["events"]) {
                let Some(tag) = event["tag"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
                    continue;
                };
                let Some(&name) = self.building_at_sight.get(&tag) else {
                    continue;
                };
                if kind(event) != name {
                    continue;
                }
                let Some(tick) = event["tick"].as_u64() else {
                    continue;
                };
                let field = match (event["kind"].as_str(), event["ready"].as_bool()) {
                    (Some("spawn"), Some(false)) => "start",
                    (Some("ready"), Some(true)) => "ready",
                    (Some("death"), Some(false)) => "ended_unfinished",
                    _ => continue,
                };
                sites[name][field] = json!(clock(tick as f64 / hz));
            }
            report["tech_under_construction_at_sight"] = sites;
        }
        report
    }
}

struct Fight {
    battle: u64,
    center: Point,
    ticks: [u32; 3],
}
impl Fight {
    fn new(battle: &Value, hz: f64, last: u32, losses: &[Value]) -> Option<Self> {
        let first = rows(&battle["losses"])
            .iter()
            .filter_map(|i| losses.get(i.as_u64()? as usize)?["tick"].as_u64())
            .min()?;
        let before = u32::try_from(first).ok()?.saturating_sub(1);
        if before > last {
            return None;
        }
        let offset = (hz * 6.).round() as u32;
        Some(Self {
            battle: battle["id"].as_u64()?,
            center: point(battle)?,
            ticks: [
                before.saturating_sub(offset),
                before,
                before.saturating_add(offset).min(last),
            ],
        })
    }

    fn result(&self, frames: &BTreeMap<u32, Vec<Unit>>, hz: f64) -> Option<Value> {
        let [a, b, c] = self.ticks;
        let earlier = frames.get(&a)?;
        let before = frames.get(&b)?;
        let later = frames.get(&c)?;
        let measure = |side: usize| {
            let mut mix = BTreeMap::new();
            let mut approached = 0;
            let mut withdrew = 0;
            let mut near = 0;
            let nearby = |u: &Unit| {
                u.kind.side == side && u.kind.field && distance2(self.center, u.pos) <= 14. * 14.
            };
            for unit in before.iter().filter(|u| nearby(u)) {
                near += 1;
                *mix.entry(unit.kind.name).or_insert(0_u32) += 1;
                let start = distance2(self.center, unit.pos).sqrt();
                // Compare only the same surviving field-unit tag, never
                // interpret a lost unit or a new spawn as movement.
                let farther = |frame: &[Unit]| {
                    frame
                        .binary_search_by_key(&unit.tag, |u| u.tag)
                        .ok()
                        .is_some_and(|i| {
                            let other = frame[i];
                            other.kind.side == side
                                && other.kind.field
                                && distance2(self.center, other.pos) >= (start + 4.).powi(2)
                        })
                };
                approached += usize::from(farther(earlier));
                withdrew += usize::from(farther(later));
            }
            let mut mix = mix.into_iter().collect::<Vec<_>>();
            mix.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
            json!({"nearby_counts":[earlier.iter().filter(|u|nearby(u)).count(),near,later.iter().filter(|u|nearby(u)).count()],
                "before_top_types":mix.into_iter().take(6).collect::<BTreeMap<_,_>>(),
                "approached":approached,"moved_away":withdrew})
        };
        Some(
            json!({"battle":self.battle,"at":self.ticks.map(|t|clock(t as f64/hz)),
            "your_team":measure(0),"opposing_team":measure(1)}),
        )
    }
}

pub(super) struct Summary {
    pub data: Value,
    // Local join keys only. Never serialize this map directly.
    pub presence: BTreeMap<u64, Value>,
}

// The geometric halves are defined by the nearest starting bases. Forward
// presence measures projection, not ownership of terrain or effective vision.
#[derive(Default)]
struct Activity {
    observed: u32,
    forward: u32,
    multiple: u32,
    first: Option<u32>,
}

struct Presence {
    starts: Vec<(usize, Point)>,
    by_player: BTreeMap<u64, Activity>,
}
impl Presence {
    fn new(facts: &Value, team: u64) -> Option<Self> {
        let players = rows(&facts["players"]);
        if players.len() > 8 || facts["blizzard_map"] != true || facts["unscaled"] == true {
            return None;
        }
        let mut starts = Vec::new();
        let initial: Vec<_> = rows(&facts["story"]["events"])
            .iter()
            .take_while(|e| e["tick"].as_u64().unwrap_or_default() <= 1)
            .filter(|e| {
                e["kind"] == "spawn"
                    && e["ready"] == true
                    && e["hallucination"] != true
                    && matches!(kind(e), "Hatchery" | "Nexus" | "CommandCenter")
            })
            .collect();
        if initial.len() != players.len() {
            return None;
        }
        for player in players {
            let pid = player["pid"].as_u64()?;
            let start = initial.iter().find(|e| e["owner_pid"] == pid)?;
            starts.push((usize::from(player["team"].as_u64()? != team), point(start)?));
        }
        Some(Self {
            starts,
            by_player: BTreeMap::new(),
        })
    }

    fn observe(&mut self, second: u32, units: &[Unit]) {
        if second < 120 {
            return;
        }
        // Count at most three units per seat and sample. The distinction
        // keeps a single long-lived scout separate from wider pressure.
        let mut observed = [None; 33];
        for u in units
            .iter()
            .filter(|u| u.kind.field && !u.kind.hallucination)
        {
            let Some(pid) = u.kind.owner.filter(|p| (1..=32).contains(p)) else {
                continue;
            };
            let count = observed[pid as usize].get_or_insert(0_u8);
            if *count >= 3 {
                continue;
            }
            let mut distance = [f32::INFINITY; 2];
            for &(side, (x, y)) in &self.starts {
                let d = (x - u.pos.0).powi(2) + (y - u.pos.1).powi(2);
                distance[side] = distance[side].min(d);
            }
            *count += u8::from(distance[1 - u.kind.side] < distance[u.kind.side]);
        }
        for (pid, count) in observed.into_iter().enumerate() {
            let Some(forward) = count else { continue };
            let tally = self.by_player.entry(pid as u64).or_default();
            tally.observed += 1;
            if forward > 0 {
                tally.forward += 1;
                tally.multiple += u32::from(forward >= 3);
                tally.first.get_or_insert(second);
            }
        }
    }

    fn result(self) -> BTreeMap<u64, Value> {
        self.by_player
            .into_iter()
            .filter(|(_, a)| a.observed >= 30)
            .map(|(pid, a)| {
                (
                    pid,
                    json!({"observed_samples":a.observed,"forward_samples":a.forward,
                "three_plus_forward_samples":a.multiple,"first_forward":a.first.map(|sec| clock(sec as f64))}),
                )
            })
            .collect()
    }
}

pub(super) fn summarize(
    data: &[u8],
    facts: &Value,
    team: u64,
    hz: f64,
    selected: &[&Value],
    important: &HashSet<u64>,
) -> Option<Summary> {
    let teams = rows(&facts["players"])
        .iter()
        .filter_map(|p| p["team"].as_u64())
        .collect::<BTreeSet<_>>();
    // A single "opposing team" comparison is meaningless for a free-for-all.
    if teams.len() != 2 || !teams.contains(&team) || !hz.is_finite() || !(1.0..=100.0).contains(&hz)
    {
        return None;
    }
    let tracks = Tracks::decode(
        data,
        u32::try_from(facts["elapsed_gameloops"].as_u64()?).ok()?,
    )?;
    let fights = selected
        .iter()
        .filter(|b| b["id"].as_u64().is_some_and(|n| important.contains(&n)))
        .filter_map(|b| Fight::new(b, hz, tracks.last, rows(&facts["events"])))
        .take(6)
        .collect::<Vec<_>>();
    let mut frames = fights
        .iter()
        .flat_map(|f| f.ticks)
        .map(|t| (t, Vec::new()))
        .collect::<BTreeMap<_, _>>();
    let minerals = rows(&facts["story"]["deposits"])
        .iter()
        .filter(|e| e["kind"] == "minerals")
        .filter_map(point)
        .take(1000)
        .collect::<Vec<_>>();
    let seconds = (tracks.last as f64 / hz).floor() as u32;
    let stride = seconds.div_ceil(4800).max(1);
    let sample = (0..=seconds)
        .step_by(stride as usize)
        .map(|s| ((s as f64 * hz).round() as u32, s))
        .collect::<BTreeMap<_, _>>();
    let ticks = sample
        .keys()
        .chain(frames.keys())
        .copied()
        .collect::<BTreeSet<_>>();
    let mut live = BTreeMap::<u32, Kind>::new();
    let mut events = rows(&facts["story"]["events"]).iter().peekable();
    let mut recon = [Recon::default(), Recon::default()];
    let mut presence = Presence::new(facts, team);
    let mut defense = expansion::Screen::new(facts, team, hz);
    let mut budget = 64_000_000usize;
    let mut ever_seen = [false; 2];
    let mut units = Vec::new();
    for tick in ticks {
        while let Some(e) =
            events.next_if(|e| e["tick"].as_u64().unwrap_or_default() <= tick as u64)
        {
            if e["kind"] == "upgrade" {
                continue;
            }
            let Some(tag) = e["tag"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
                continue;
            };
            if let Some(unit) = Kind::new(e, team) {
                live.insert(tag, unit);
            } else {
                live.remove(&tag);
            }
        }
        budget = budget.checked_sub(live.len())?;
        units.clear();
        // Ordered tags keep simultaneous sightings and battle comparisons
        // reproducible even though the simulation's track map is unordered.
        for (&tag, &kind) in &live {
            if let Some(pos) = tracks.at(tag, tick) {
                ever_seen[kind.side] = true;
                units.push(Unit { tag, kind, pos });
            }
        }
        if let Some(&sec) = sample.get(&tick) {
            defense.observe(sec, &units);
            if let Some(activity) = presence.as_mut() {
                activity.observe(sec, &units);
            }
            for (side, report) in recon.iter_mut().enumerate() {
                report.observe(sec, side, &units, &minerals, &mut budget)?;
            }
        }
        if let Some(frame) = frames.get_mut(&tick) {
            frame.extend(units.iter().copied().filter(|u| u.kind.field));
        }
    }
    if ever_seen != [true, true] {
        return None;
    }
    let [own, opposing] = recon;
    let summary = fights
        .iter()
        .filter_map(|f| f.result(&frames, hz))
        .collect::<Vec<_>>();
    let mut data = json!({"through":clock(tracks.last as f64/hz),"sample_seconds":stride,
        "scouting":{"your_team":own.result(facts,hz),"opposing_team":opposing.result(facts,hz)},"fights":summary});
    defense.finish(&mut data);
    if let Some(measured) = production::summarize(tracks.orders, facts, team, tracks.last, hz) {
        data["production_windows"] = measured;
    }
    Some(Summary {
        data,
        presence: presence.map(Presence::result).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn abs(out: &mut Vec<u8>, tick: u32, x: u16, y: u16) {
        out.push(0);
        out.extend(tick.to_le_bytes());
        out.extend(x.to_le_bytes());
        out.extend(y.to_le_bytes());
    }
    fn header(n: u32) -> Vec<u8> {
        let mut b = b"POS2".to_vec();
        for v in [30u32, 31, n] {
            b.extend(v.to_le_bytes());
        }
        b
    }
    fn track(b: &mut Vec<u8>, tag: u32, n: u32) {
        b.extend(tag.to_le_bytes());
        b.extend(n.to_le_bytes());
    }

    #[test]
    fn presence_uses_distinct_observed_seconds_per_player_without_illusions() {
        let mut activity = Presence {
            starts: vec![(0, (10., 10.)), (1, (90., 10.))],
            by_player: BTreeMap::new(),
        };
        let kind = Kind::new(
            &json!({"owner_pid":1,"team":0,"unit":"Marine","ready":true,"category":"army"}),
            0,
        )
        .unwrap();
        let home = Unit {
            tag: 1,
            kind,
            pos: (10., 10.),
        };
        let away = Unit {
            tag: 2,
            kind,
            pos: (80., 10.),
        };
        let copy = Unit {
            tag: 3,
            kind: Kind {
                hallucination: true,
                ..kind
            },
            pos: away.pos,
        };
        let other = Unit {
            tag: 4,
            kind: Kind {
                side: 1,
                owner: Some(2),
                ..kind
            },
            pos: away.pos,
        };
        for s in 90..135 {
            activity.observe(s, &[home, copy, other]);
        }
        for s in 135..140 {
            activity.observe(s, &[home, away, copy]);
        }
        for s in 140..150 {
            activity.observe(
                s,
                &[home, away, Unit { tag: 5, ..away }, Unit { tag: 6, ..away }],
            );
        }
        let result = activity.result();
        assert_eq!(result.len(), 1);
        assert_eq!(
            result[&1],
            json!({"observed_samples":30,"forward_samples":15,"three_plus_forward_samples":10,"first_forward":"2:15"})
        );
    }

    #[test]
    fn delta_and_hidden_intervals_match_the_viewer() {
        let mut b = header(1);
        track(&mut b, 42, 6);
        abs(&mut b, 2, 10 * 128, 11 * 128);
        b.extend([1, 1, 255]);
        abs(&mut b, 4, HIDDEN, HIDDEN);
        abs(&mut b, 18, 12 * 128, 15 * 128);
        b.extend([8, 0, 0]);
        abs(&mut b, 27, HIDDEN, HIDDEN);
        let t = Tracks::decode(&b, 30).unwrap();
        assert_eq!(t.at(42, 1), None);
        assert_eq!(t.at(42, 3), Some((10. + 1. / 128., 11. - 1. / 128.)));
        assert_eq!(t.at(42, 4), None);
        assert_eq!(t.at(42, 17), None);
        assert_eq!(t.at(42, 18), Some((12., 15.)));
        assert_eq!(t.at(42, 23), Some((12., 15.)));
        assert_eq!(t.at(42, 27), None);
        for n in 0..b.len() {
            assert!(Tracks::decode(&b[..n], 30).is_none());
        }
        assert!(Tracks::decode(&b, 32).is_none());
        let mut with_orders = b.clone();
        with_orders.extend_from_slice(b"ORD1\x02\0\0\0[]");
        assert_eq!(
            Tracks::decode(&with_orders, 30).unwrap().at(42, 23),
            t.at(42, 23)
        );
        with_orders.pop();
        assert!(Tracks::decode(&with_orders, 30).is_none());
        b.push(0);
        assert!(Tracks::decode(&b, 30).is_none());
    }
    #[test]
    fn rejects_gaps_or_duplicate_tracks_instead_of_guessing() {
        let mut b = header(1);
        track(&mut b, 1, 2);
        abs(&mut b, 2, 100, 100);
        b.extend([10, 1, 0]);
        assert!(Tracks::decode(&b, 30).is_none());
        let mut b = header(2);
        for _ in 0..2 {
            track(&mut b, 5, 1);
            abs(&mut b, 1, 1, 1);
        }
        assert!(Tracks::decode(&b, 30).is_none());
    }

    #[test]
    fn possible_sight_follows_the_unfinished_site_instead_of_a_later_completed_copy() {
        let mut b = header(2);
        for tag in [444111, 771199] {
            track(&mut b, tag, 2);
            abs(&mut b, 0, 20 * 128, 20 * 128);
            b.extend([30, 0, 0]);
        }
        let facts = json!({"elapsed_gameloops":30,"players":[{"team":0},{"team":1}],
        "story":{"events":[
            {"tick":0,"kind":"spawn","tag":771199,"team":0,"category":"army","unit":"Marine","ready":true},
            {"tick":5,"kind":"spawn","tag":444111,"team":1,"category":"building","unit":"Spire","ready":false},
            {"tick":7,"kind":"spawn","tag":444112,"team":1,"category":"building","unit":"Spire","ready":false},
            {"tick":12,"kind":"death","tag":444111,"team":1,"category":"building","unit":"Spire","ready":false},
            {"tick":20,"kind":"ready","tag":444112,"team":1,"category":"building","unit":"Spire","ready":true}
        ]}});
        let result = summarize(&b, &facts, 0, 1., &[], &HashSet::new())
            .unwrap()
            .data;
        let report = &result["scouting"]["your_team"];
        assert_eq!(report["tech_possible_first_sight"]["Spire"], "0:05");
        assert_eq!(
            report["tech_under_construction_at_sight"]["Spire"],
            json!({"start":"0:05","ended_unfinished":"0:12"})
        );
        assert!(!report.to_string().contains("444111"));
    }

    #[test]
    fn hall_start_and_opportunity_are_different_and_no_private_positions_escape() {
        let mut b = header(2);
        track(&mut b, 444111, 2);
        abs(&mut b, 5, 20 * 128, 20 * 128);
        b.extend([25, 0, 0]);
        track(&mut b, 771199, 6);
        abs(&mut b, 0, 5 * 128, 20 * 128);
        b.extend([7, 0, 0]);
        abs(&mut b, 8, 11 * 128, 20 * 128);
        abs(&mut b, 9, HIDDEN, HIDDEN);
        abs(&mut b, 23, 11 * 128, 20 * 128);
        b.extend([7, 0, 0]);
        let mut facts = json!({"elapsed_gameloops":30,"players":[{"team":0},{"team":1}],
        "events":[{"tick":9}],"story":{"events":[
            {"tick":0,"kind":"spawn","tag":771199,"team":0,"category":"army","unit":"Marine","ready":true,"owner_name":"secret"},
            {"tick":5,"kind":"spawn","tag":444111,"team":1,"category":"building","unit":"Hatchery","ready":false},
            {"tick":12,"kind":"ready","tag":444111,"team":1,"category":"building","unit":"Hatchery","ready":true}
        ]}});
        let battle = json!({"id":4,"x":20,"y":20,"losses":[0]});
        let v = summarize(&b, &facts, 0, 1., &[&battle], &HashSet::from([4]))
            .unwrap()
            .data;
        let own = &v["scouting"]["your_team"];
        assert_eq!(own["small_group_windows"], 2);
        assert_eq!(
            own["enemy_halls"][0],
            json!({"at_site_from":"0:05","possible_first_sight":"0:08","source":"Marine","under_construction":true})
        );
        assert_eq!(
            v["fights"][0]["your_team"]["nearby_counts"],
            json!([0, 1, 0])
        );
        assert_eq!(v["fights"][0]["your_team"]["approached"], 1);
        assert_eq!(v["fights"][0]["your_team"]["moved_away"], 0);
        for forbidden in ["\"x\":", "\"y\":", "secret", "444111", "771199"] {
            assert!(!v.to_string().contains(forbidden));
        }
        let enemy = summarize(&b, &facts, 1, 1., &[], &HashSet::new())
            .unwrap()
            .data;
        assert_eq!(enemy["scouting"]["opposing_team"], *own);
        facts["story"]["events"][0]["hallucination"] = json!(true);
        facts["story"]["events"][0]["unit"] = json!("Phoenix");
        let illusion = summarize(&b, &facts, 0, 1., &[&battle], &HashSet::from([4]))
            .unwrap()
            .data;
        let visits = &illusion["scouting"]["your_team"];
        assert_eq!(visits["enemy_halls"][0]["source_hallucination"], true);
        assert_eq!(visits["enemy_halls"][0]["source"], "Phoenix");
        assert_eq!(
            illusion["fights"][0]["your_team"]["nearby_counts"],
            json!([0, 0, 0])
        );
        facts["players"]
            .as_array_mut()
            .unwrap()
            .push(json!({"team":2}));
        assert!(summarize(&b, &facts, 0, 1., &[], &HashSet::new()).is_none());
    }
}
