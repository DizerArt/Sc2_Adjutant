use super::{Error, Result, cache, protocol};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

// 1/128 cell, enough resolution to stay subpixel even at maximum map zoom.
// The reserved pair explicitly ends visibility (transports, gas, death).
const MISSING: (u16, u16) = (u16::MAX, u16::MAX);
const SCALE: f32 = 128.;
type Point = (u16, u16);

#[derive(Default)]
struct Path {
    points: Vec<(u32, Point)>,
    last_seen: Option<u32>,
}

impl Path {
    // POS2 is little-endian. A normal step takes three bytes (elapsed loops,
    // signed dx, signed dy). Zero introduces an absolute u32/u16/u16 sample
    // for the first point, a long pause, a jump, or a visibility transition.
    // Delta compression never alters a quantized game coordinate.
    fn encode(self, bytes: &mut Vec<u8>) -> Result<()> {
        let mut previous = None;
        for (tick, xy) in self.points {
            if let Some((t, (x, y))) = previous
                && xy != MISSING
                && (x, y) != MISSING
                && let Ok(dt) = u8::try_from(tick - t)
                && let Ok(dx) = i8::try_from(i32::from(xy.0) - i32::from(x))
                && let Ok(dy) = i8::try_from(i32::from(xy.1) - i32::from(y))
            {
                bytes.extend_from_slice(&[dt, dx as u8, dy as u8]);
            } else {
                bytes.push(0);
                bytes.extend_from_slice(&tick.to_le_bytes());
                bytes.extend_from_slice(&xy.0.to_le_bytes());
                bytes.extend_from_slice(&xy.1.to_le_bytes());
            }
            if bytes.len() > cache::MAX_BYTES {
                return Err(Error::TooLarge);
            }
            previous = Some((tick, xy));
        }
        Ok(())
    }

    // Drop redundant interior points of a stationary run. Keep both ends so a
    // parked tank never appears to creep forward while waiting to move.
    fn push(&mut self, tick: u32, xy: Point) -> usize {
        let n = self.points.len();
        if n > 1 && self.points[n - 1].1 == xy && self.points[n - 2].1 == xy {
            self.points[n - 1].0 = tick;
            0
        } else {
            self.points.push((tick, xy));
            1
        }
    }
}

pub(super) struct Tracks {
    paths: HashMap<u32, Path>,
    owners: HashSet<i32>,
    // Independent tracker observations, including the initial bases, guard
    // against associating another revision of the simulation with this replay.
    checks: HashMap<u32, Vec<(u32, f32, f32)>>,
    checked: usize,
    matched: usize,
    live: Vec<u32>,
    points: usize,
    frames: u32,
    duration: u32,
    tick: Option<u32>,
}

fn coord(x: f32, y: f32) -> Result<Point> {
    if !x.is_finite() || !y.is_finite() || !(0.0..512.).contains(&x) || !(0.0..512.).contains(&y) {
        return Err(Error::Mismatch);
    }
    Ok((
        ((x * SCALE).round() as u16).min(u16::MAX - 1),
        ((y * SCALE).round() as u16).min(u16::MAX - 1),
    ))
}

fn id(v: &Value) -> Option<u32> {
    v["tag"].as_u64().and_then(|t| t.try_into().ok())
}

impl Tracks {
    pub(super) fn new(data: &Value, duration: u32) -> Result<Self> {
        if data["elapsed_gameloops"] != duration || duration == 0 {
            return Err(Error::Source);
        }
        let story = &data["story"];
        let mut paths = HashMap::new();
        let mut checks = HashMap::<u32, Vec<(u32, f32, f32)>>::new();
        let events = story["events"].as_array().ok_or(Error::Mismatch)?;
        let mut deaths = HashSet::new();
        for event in events {
            if let Some(tag) = id(event) {
                paths.entry(tag).or_insert_with(Path::default);
                if event["kind"] == "death"
                    && let Some(tick) = event["tick"].as_u64()
                {
                    deaths.insert((tag, tick));
                }
            }
        }
        let samples = story["movement"]["samples"]
            .as_array()
            .ok_or(Error::Mismatch)?;
        for sample in samples.iter().chain(
            events
                .iter()
                .filter(|v| v["kind"] == "spawn" && v["tick"] == 0),
        ) {
            if let (Some(tag), Some(tick), Some(x), Some(y)) = (
                id(sample),
                sample["tick"].as_u64(),
                sample["x"].as_f64(),
                sample["y"].as_f64(),
            ) {
                // The tracker can report a final position on the death loop,
                // after the simulator has already removed that unit.
                if deaths.contains(&(tag, tick)) {
                    continue;
                }
                checks
                    .entry(tick as u32)
                    .or_default()
                    .push((tag, x as f32, y as f32));
            }
        }
        let owners = data["players"]
            .as_array()
            .ok_or(Error::Mismatch)?
            .iter()
            .filter_map(|p| p["pid"].as_i64().map(|n| n as i32))
            .collect();
        Ok(Self {
            paths,
            owners,
            checks,
            checked: 0,
            matched: 0,
            live: Vec::new(),
            points: 0,
            frames: 0,
            duration,
            tick: None,
        })
    }

    pub(super) fn insert(&mut self, frame: protocol::Frame) -> Result<()> {
        let tick = frame.tick;
        if tick > self.duration || tick != self.frames {
            return Err(Error::Mismatch);
        }
        let raw = frame.raw.ok_or(Error::Stream)?;
        let mut passengers = HashSet::new();
        for unit in &raw.units {
            for cargo in &unit.passengers {
                passengers.insert(cargo.tag);
            }
        }
        for u in raw.units {
            if !self.owners.contains(&u.owner) || u.display != 1 || passengers.contains(&u.tag) {
                continue;
            }
            // The low word is the replay's packed unit index + recycle count.
            // Never match by type, array order, or proximity.
            let tag = u.tag as u32;
            let (Some(path), Some(p)) = (self.paths.get_mut(&tag), u.pos) else {
                continue;
            };
            if path.last_seen == Some(tick) {
                return Err(Error::Mismatch);
            }
            if path.last_seen.is_none() {
                self.live.push(tag);
            }
            path.last_seen = Some(tick);
            self.points += path.push(tick, coord(p.x, p.y)?);
        }
        self.live.retain(|tag| {
            let path = self.paths.get_mut(tag).unwrap();
            if path.last_seen == Some(tick) {
                return true;
            }
            path.last_seen = None;
            self.points += path.push(tick, MISSING);
            false
        });
        if self.points > cache::MAX_POINTS {
            return Err(Error::TooLarge);
        }
        if let Some(rows) = self.checks.get(&tick) {
            for &(tag, x, y) in rows {
                self.checked += 1;
                if let Some((_, (a, b))) = self.paths.get(&tag).and_then(|p| p.points.last())
                    && (*a, *b) != MISSING
                    && (f32::from(*a) / SCALE - x).hypot(f32::from(*b) / SCALE - y) < 2.0
                {
                    self.matched += 1;
                } else {
                    #[cfg(test)]
                    if self.checked - self.matched <= 5 {
                        eprintln!(
                            "Unmatched tracker sample {tag} at {tick}: ({x}, {y}) vs {:?}",
                            self.paths.get(&tag).and_then(|p| p.points.last())
                        );
                    }
                }
            }
        }
        self.tick = Some(tick);
        self.frames += 1;
        Ok(())
    }

    pub(super) fn finish(self, completed: bool) -> Result<Vec<u8>> {
        #[cfg(test)]
        eprintln!(
            "Frames {}, end {:?}/{}, matched {}/{} checkpoints, tracks {}, points {}",
            self.frames,
            self.tick,
            self.duration,
            self.matched,
            self.checked,
            self.paths.len(),
            self.points
        );
        // Some replays keep recording after SC2 reports Status.ended. Only
        // accept a short post-game tail (at most ten seconds and 5%). The
        // renderer retains the final sample's real time and never extrapolates.
        let tail = if completed {
            (self.duration / 20).clamp(4, 224)
        } else {
            0
        };
        if self.tick.is_none_or(|t| self.duration - t > tail)
            || self.matched == 0
            || self.matched * 10 < self.checked * 8
        {
            return Err(Error::Mismatch);
        }
        let mut out = Vec::with_capacity(self.points * 3 + self.paths.len() * 16 + 16);
        out.extend_from_slice(cache::MAGIC);
        let mut paths: Vec<_> = self
            .paths
            .into_iter()
            .filter(|(_, path)| !path.points.is_empty())
            .collect();
        paths.sort_unstable_by_key(|row| row.0);
        for n in [self.duration, self.frames, paths.len() as u32] {
            out.extend_from_slice(&n.to_le_bytes());
        }
        for (tag, path) in paths {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&(path.points.len() as u32).to_le_bytes());
            path.encode(&mut out)?;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::{Frame, Passenger, Raw, Unit};
    use serde_json::json;

    const TAG: u32 = 0xf0000001;

    fn story() -> Value {
        json!({
            "elapsed_gameloops": 64,
            "players": [{"pid": 1}],
            "story": {
                "events": [
                    {"tag": TAG, "tick": 0, "x": 1, "y": 2, "kind": "spawn"},
                    {"tag": TAG+1, "tick": 1, "kind": "spawn"},
                    {"tag": TAG+1, "tick": 32, "kind": "death"}
                ],
                "movement": { "samples": [
                    {"tag": TAG, "tick": 19, "x": 3,"y": 1},
                    {"tag": TAG+1, "tick": 32, "x": 42,"y": 1}
                ]}
            },
            "battles": [{"start": 46, "end": 48, "losses": [{},{}]}]
        })
    }

    fn unit(tag: u32, x: f32, y: f32) -> Unit {
        Unit {
            tag: (1u64 << 32) | u64::from(tag),
            owner: 1,
            display: 1,
            pos: Some(protocol::Point { x, y }),
            ..Default::default()
        }
    }

    fn frame(tick: u32, units: Vec<Unit>) -> Frame {
        Frame {
            tick,
            raw: Some(Raw { units }),
        }
    }

    #[test]
    fn compact_stream_preserves_signed_motion_discontinuities_and_long_pauses() {
        let mut path = Path::default();
        for (t, p) in [
            (0, (130, 14)),
            (1, (2, 141)),
            (2, (180, 141)),
            (3, MISSING),
            (4, (81, 9)),
            (400, (81, 9)),
        ] {
            path.push(t, p);
        }
        let mut output = Vec::new();
        path.encode(&mut output).unwrap();
        assert_eq!(output.len(), 5 * 9 + 3);
        assert_eq!(&output[0..12], &[0, 0, 0, 0, 0, 130, 0, 14, 0, 1, 128, 127]);
        assert_eq!(&output[12..21], &[0, 2, 0, 0, 0, 180, 0, 141, 0]);
        assert_eq!(&output[21..30], &[0, 3, 0, 0, 0, 255, 255, 255, 255]);
        assert_eq!(&output[39..], &[0, 144, 1, 0, 0, 81, 0, 9, 0]);
    }

    #[test]
    fn verifies_live_tracker_samples_and_excludes_death_loops() {
        let t = Tracks::new(&story(), 64).unwrap();
        assert!(t.checks.contains_key(&19));
        assert!(!t.checks.contains_key(&32));
        assert!(matches!(Tracks::new(&story(), 65), Err(Error::Source)));
    }

    #[test]
    fn keeps_parked_endpoints_and_hides_loaded_units_until_unloaded() {
        let mut t = Tracks::new(&story(), 64).unwrap();
        let passenger = unit(TAG, 1.125, 2.5);
        for tick in 0..=15 {
            t.insert(frame(tick, vec![passenger.clone()])).unwrap();
        }
        let mut transport = unit(TAG + 1, 21., 32.);
        transport.passengers.push(Passenger { tag: passenger.tag });
        t.insert(frame(16, vec![passenger.clone(), transport]))
            .unwrap();
        t.insert(frame(17, vec![])).unwrap();
        t.insert(frame(18, vec![])).unwrap();
        t.insert(frame(19, vec![unit(TAG, 3., 1.)])).unwrap();
        assert_eq!(
            t.paths[&TAG].points,
            vec![
                (0, (144, 320)),
                (15, (144, 320)),
                (16, MISSING),
                (19, (384, 128))
            ]
        );
        assert_eq!(t.paths[&(TAG + 1)].points[1], (17, MISSING));
        assert_eq!((t.checked, t.matched), (2, 2));
        assert!(matches!(t.finish(false), Err(Error::Mismatch)));
    }

    #[test]
    fn rejects_invalid_units_duplicate_observations_and_unobserved_gaps() {
        let start = || Tracks::new(&story(), 64).unwrap();
        let u = unit(TAG, 1., 2.);
        let mut t = start();
        assert!(t.insert(frame(1, vec![])).is_err());
        assert!(t.insert(frame(0, vec![u.clone(), u.clone()])).is_err());
        let mut t = start();
        t.insert(frame(
            0,
            vec![
                Unit {
                    display: 2,
                    ..u.clone()
                },
                Unit { owner: 16, ..u },
            ],
        ))
        .unwrap();
        assert!(t.paths[&TAG].points.is_empty());
        assert!(t.insert(frame(0, vec![])).is_err());
        assert!(t.insert(frame(2, vec![])).is_err());
        assert!(coord(f32::NAN, 0.).is_err());
        assert!(coord(512., 0.).is_err());
        assert_ne!(coord(511.999, 511.999).unwrap(), MISSING);
    }

    #[test]
    fn only_a_confirmed_game_end_can_have_a_short_unsimulated_tail() {
        for (tick, completed, valid) in [(25, true, false), (61, false, false), (61, true, true)] {
            let mut t = Tracks::new(&story(), 64).unwrap();
            t.insert(frame(0, vec![unit(TAG, 1., 2.)])).unwrap();
            while t.tick.unwrap() < tick {
                let step = t.tick.unwrap() + 1;
                t.insert(frame(step, vec![unit(TAG, 3., 1.)])).unwrap();
            }
            assert_eq!(t.finish(completed).is_ok(), valid);
        }
    }

    #[test]
    fn fails_closed_when_positions_disagree_with_an_independent_live_sample() {
        for correct in [false, true] {
            let mut t = Tracks::new(&story(), 64).unwrap();
            let mut tick = 0;
            loop {
                let u = if correct && tick >= 19 {
                    unit(TAG, 3., 1.)
                } else {
                    unit(TAG, 1., 2.)
                };
                t.insert(frame(tick, vec![u])).unwrap();
                if tick == 64 {
                    break;
                }
                tick += 1;
            }
            assert_eq!(t.checked, 2);
            assert_eq!(t.finish(false).is_ok(), correct);
        }
    }
}
