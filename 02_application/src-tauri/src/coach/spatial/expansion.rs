//! First hostile contact at an unfinished mining expansion. Track only a
//! bounded set of known attackers and defenders using the local motion cache.
//! Distances are geometric, not line of sight or an ability to engage.
use super::{BTreeMap, Unit, Value, clock, distance2, json, rows};
use crate::coach::opening::{Bases, SECONDS};

#[derive(Default)]
pub(super) struct Screen {
    sites: [Option<u32>; 2],
    // Nearest prior samples for a potential interception, keyed by both tags.
    near: BTreeMap<(u32, u32), u32>,
    contact: [Option<Value>; 2],
}

fn field(u: &Unit) -> bool {
    u.kind.field
        && !u.kind.hallucination
        && !matches!(
            u.kind.name,
            "Observer"
                | "ObserverSiegeMode"
                | "Overseer"
                | "OverseerSiegeMode"
                | "Overlord"
                | "OverlordTransport"
                | "WarpPrism"
                | "WarpPrismPhasing"
                | "Medivac"
        )
}

impl Screen {
    pub(super) fn new(facts: &Value, team: u64, hz: f64) -> Self {
        let mut screen = Self::default();
        let bases = Bases::new(facts, hz);
        for p in rows(&facts["players"]) {
            if let (Some(t), Some(pid)) = (p["team"].as_u64(), p["pid"].as_u64()) {
                screen.sites[usize::from(t != team)] = bases
                    .first_expansion(pid)
                    .and_then(|tag| u32::try_from(tag).ok());
            }
        }
        screen
    }

    pub(super) fn observe(&mut self, second: u32, units: &[Unit]) {
        if second > SECONDS as u32 || self.sites.iter().all(Option::is_none) {
            return;
        }
        self.near.retain(|_, at| second.saturating_sub(*at) <= 35);
        let combat: Vec<_> = units.iter().filter(|u| field(u)).take(65).collect();
        if combat.len() > 64 {
            return;
        }
        for owner in 0..2 {
            let Some(tag) = self.sites[owner] else {
                continue;
            };
            let Some(site) = units
                .iter()
                .find(|u| u.tag == tag && u.kind.side == owner && u.kind.hall() && !u.kind.ready)
            else {
                continue;
            };
            let attackers = || combat.iter().copied().filter(|u| u.kind.side != owner);
            let defenders = || combat.iter().copied().filter(|u| u.kind.side == owner);
            let close = |u: &Unit| distance2(u.pos, site.pos) <= 100.;
            let mut here = BTreeMap::new();
            for a in attackers().filter(|u| close(u)) {
                *here.entry(a.kind.name).or_insert(0_u32) += 1;
            }
            if here.is_empty() {
                for a in attackers() {
                    for d in defenders().filter(|d| distance2(a.pos, d.pos) <= 64.) {
                        if self.near.len() < 4096 {
                            self.near.insert((a.tag, d.tag), second);
                        }
                    }
                }
                continue;
            }
            let mut nearby = BTreeMap::new();
            let mut away = BTreeMap::new();
            let mut earlier = None;
            for d in defenders() {
                if close(d) {
                    *nearby.entry(d.kind.name).or_insert(0_u32) += 1;
                } else {
                    *away.entry(d.kind.name).or_insert(0_u32) += 1;
                    for a in attackers().filter(|a| close(a)) {
                        if let Some(at) = self.near.get(&(a.tag, d.tag)) {
                            earlier.get_or_insert_with(||json!({"at":clock(*at as f64),"attacker":a.kind.name,"defender":d.kind.name}));
                        }
                    }
                }
            }
            self.contact[owner] = Some(json!({"defending":if owner==0{"you"}else{"opponent"},
                "first_sample":clock(second as f64),"unfinished":site.kind.name,"attackers_within_10":here,
                "defenders_within_10":nearby,"defenders_farther_than_10":away,"earlier_pair_within_8":earlier}));
            self.sites[owner] = None;
        }
    }

    pub(super) fn finish(self, report: &mut Value) {
        let found: Vec<_> = self.contact.into_iter().flatten().collect();
        if !found.is_empty() {
            report["expansion_defense"] = json!(found);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::Kind;
    use super::*;

    fn unit(tag: u32, name: &'static str, side: usize, field: bool, x: f32) -> Unit {
        Unit {
            tag,
            kind: Kind {
                owner: Some(side as u64 + 1),
                side,
                name,
                ready: field,
                mobile: field,
                field,
                hallucination: false,
                range2: 64.,
            },
            pos: (x, 30.),
        }
    }
    #[test]
    fn only_a_tracked_pair_can_link_prior_contact_to_a_bypass() {
        let mut screen = Screen {
            sites: [Some(5), None],
            ..Default::default()
        };
        let base = unit(5, "CommandCenter", 0, false, 30.);
        let reaper = unit(10, "Reaper", 0, true, 50.);
        let ling = unit(12, "Zergling", 1, true, 49.);
        screen.observe(146, &[base, reaper, ling]);
        let mut fake = unit(13, "Phoenix", 1, true, 29.);
        fake.kind.hallucination = true;
        screen.observe(147, &[base, reaper, fake]);
        let hit = unit(12, "Zergling", 1, true, 33.);
        screen.observe(151, &[base, reaper, hit]);
        let mut data = json!({});
        screen.finish(&mut data);
        let contact = &data["expansion_defense"][0];
        assert_eq!(contact["first_sample"], "2:31");
        assert_eq!(contact["attackers_within_10"], json!({"Zergling":1}));
        assert_eq!(contact["defenders_farther_than_10"], json!({"Reaper":1}));
        assert_eq!(contact["earlier_pair_within_8"]["at"], "2:26");
        assert!(!data.to_string().contains("tag"));
        let mut screen = Screen {
            sites: [Some(5), None],
            ..Default::default()
        };
        screen.observe(146, &[base, reaper, ling]);
        screen.observe(151, &[base, reaper, unit(11, "Zergling", 1, true, 33.)]);
        let mut other = json!({});
        screen.finish(&mut other);
        assert!(other["expansion_defense"][0]["earlier_pair_within_8"].is_null());
    }
}
