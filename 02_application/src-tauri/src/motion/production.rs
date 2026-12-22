//! Observe production in the same omniscient frames as movement. The catalogue
//! belongs to the recording's build. Never send commands to SC2 or use a
//! current-patch ability number to interpret an older replay.
use super::{cache, protocol as api};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const MAX_ORDERS: usize = 20_000;
const MAX_SAMPLES: usize = 200_000;
const MAX_TAIL: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Building,
    Unit,
    Upgrade,
}

struct Product {
    name: String,
    kind: Kind,
}

// A producer and the thing under construction are separate raw units.
// A worker's command must not appear as a second building.
#[derive(Clone, Copy)]
enum Action {
    Place(usize),
    Produce(usize),
}

struct Catalog {
    products: Vec<Product>,
    units: HashMap<u32, usize>,
    actions: HashMap<u32, Action>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

impl Catalog {
    fn new(raw: api::Catalog) -> Self {
        let mut products = Vec::new();
        let mut units = HashMap::new();
        let mut by_ability = HashMap::new();
        let mut by_name = HashMap::new();
        let mut actions = HashMap::new();
        for unit in raw.units {
            if unit.id == 0 || !valid_name(&unit.name) {
                continue;
            }
            let product = products.len();
            units.insert(unit.id, product);
            by_name.insert(unit.name.clone(), product);
            if unit.ability != 0 && (unit.available || !by_ability.contains_key(&unit.ability)) {
                by_ability.insert(unit.ability, product);
            }
            products.push(Product {
                name: unit.name,
                kind: if unit.attributes.contains(&8) {
                    Kind::Building
                } else {
                    Kind::Unit
                },
            });
        }
        for upgrade in raw.upgrades {
            if upgrade.ability == 0 || !valid_name(&upgrade.name) {
                continue;
            }
            actions.insert(upgrade.ability, Action::Produce(products.len()));
            products.push(Product {
                name: upgrade.name,
                kind: Kind::Upgrade,
            });
        }
        for a in raw.abilities {
            if a.id == 0 || actions.contains_key(&a.id) {
                continue;
            }
            let link = a.link.as_str();
            // Some builds report the old combined plating button under a
            // different Armory ability from the one listed in UpgradeData.
            if link == "ArmoryResearch" && a.button.starts_with("TerranVehicleAndShipPlatingLevel")
            {
                let name = a.button.replace("Plating", "Armors");
                if let Some(id) = products
                    .iter()
                    .position(|p| p.kind == Kind::Upgrade && p.name == name)
                {
                    actions.insert(a.id, Action::Produce(id));
                }
                continue;
            }
            let placement = matches!(
                link,
                "TerranBuild" | "ZergBuild" | "ProtossBuild" | "BuildNydusCanal" | "WarpGateTrain"
            ) || link.ends_with("AddOns");
            // UnitTypeData also associates products with lift, siege, burrow,
            // hallucinations and other mode changes. Those are not production.
            if !placement
                && !link.ends_with("Train")
                && !link.starts_with("UpgradeTo")
                && !matches!(
                    link,
                    "TrainQueen"
                        | "NexusTrainMothership"
                        | "NexusTrainMothershipCore"
                        | "MorphZerglingToBaneling"
                        | "MorphToBaneling"
                        | "MorphToRavager"
                        | "MorphToBroodLord"
                        | "MorphToOverseer"
                        | "MorphToTransportOverlord"
                        | "LurkerAspectMP"
                        | "LurkerAspectMPFromHydraliskBurrowed"
                        | "MorphToLurker"
                        | "ArmSiloWithNuke"
                        | "CarrierHangar"
                        | "MorphBuildingGatewayWarpGateFree"
                )
            {
                continue;
            }
            let alias = match (link, a.index) {
                ("ArmSiloWithNuke", 0) => "Nuke",
                ("MorphBuildingGatewayWarpGateFree", 0) => "WarpGate",
                ("LurkerAspectMP" | "MorphToLurker", 0) => "LurkerMP",
                _ => a.button.as_str(),
            };
            let Some(&product) = by_ability.get(&a.id).or_else(|| by_name.get(alias)) else {
                continue;
            };
            actions.insert(
                a.id,
                if placement {
                    Action::Place(product)
                } else {
                    Action::Produce(product)
                },
            );
        }
        Self {
            products,
            units,
            actions,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Slot {
    owner: i32,
    producer: u64,
    product: usize,
    queued: bool,
    lane: u16,
}

#[derive(Serialize)]
struct Interval {
    pid: i32,
    name: String,
    kind: Kind,
    start: u32,
    end: u32,
    queued: bool,
    count: u32,
    // Tick / thousandths complete. Sampled directly, so pauses and boosts
    // are not extrapolated from a fixed build time.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    samples: Vec<u32>,
}

pub(super) struct Recorder {
    catalog: Catalog,
    players: HashSet<i32>,
    rows: Vec<Interval>,
    active: HashMap<Slot, usize>,
    samples: usize,
    overflow: bool,
}

impl Recorder {
    pub(super) fn new(raw: api::Catalog, data: &Value) -> Self {
        let players = data["players"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["pid"].as_i64().map(|id| id as i32))
            .collect();
        Self {
            catalog: Catalog::new(raw),
            players,
            rows: Vec::new(),
            active: HashMap::new(),
            samples: 0,
            overflow: false,
        }
    }

    fn observe(&mut self, tick: u32, mut slot: Slot, progress: f32) {
        if self.overflow {
            return;
        }
        let index = loop {
            let Some(&index) = self.active.get(&slot) else {
                if self.rows.len() >= MAX_ORDERS {
                    self.overflow = true;
                    return;
                }
                let index = self.rows.len();
                let product = &self.catalog.products[slot.product];
                self.rows.push(Interval {
                    pid: slot.owner,
                    name: product.name.clone(),
                    kind: product.kind,
                    queued: slot.queued,
                    count: if product.name == "Zergling" { 2 } else { 1 },
                    start: tick,
                    end: tick,
                    samples: Vec::new(),
                });
                self.active.insert(slot, index);
                break index;
            };
            if self.rows[index].end == tick {
                let reset = self.rows[index]
                    .samples
                    .last()
                    .is_some_and(|last| *last as f32 > progress * 1000. + 5.);
                if !reset {
                    break index;
                }
                // A queue can move straight to the next unit of the same
                // type on the next loop without passing through idle.
                self.active.remove(&slot);
                continue;
            }
            // Identical orders on a reactor or waiting in the same queue.
            if slot.lane >= 255 {
                self.overflow = true;
                return;
            }
            slot.lane += 1;
        };
        let row = &mut self.rows[index];
        row.end = tick + 1;
        if slot.queued || !progress.is_finite() || !(0.0..=1.0).contains(&progress) {
            return;
        }
        let value = (progress * 1000.).round() as u32;
        let samples = &mut row.samples;
        let len = samples.len();
        if len > 0 && samples[len - 1] == value {
            return;
        }
        if len > 0 && value > samples[len - 1] && tick - samples[len - 2] < 12 && value < 990 {
            return;
        }
        if self.samples >= MAX_SAMPLES {
            self.overflow = true;
            return;
        }
        samples.extend([tick, value]);
        self.samples += 1;
    }

    pub(super) fn insert(&mut self, frame: &api::Frame) {
        if self.overflow {
            return;
        }
        let Some(raw) = &frame.raw else {
            return;
        };
        let tick = frame.tick;
        let mut construction = Vec::new();
        for u in &raw.units {
            if u.display != 1 || u.build_progress >= 1. || !self.players.contains(&u.owner) {
                continue;
            }
            let Some(&product) = self.catalog.units.get(&u.unit_type) else {
                continue;
            };
            let name = &self.catalog.products[product].name;
            if name == "Egg" || name.ends_with("Cocoon") || name.ends_with("Egg") {
                continue;
            }
            construction.push((u, product));
            self.observe(
                tick,
                Slot {
                    owner: u.owner,
                    producer: u.tag,
                    product,
                    queued: false,
                    lane: 0,
                },
                u.build_progress,
            );
        }
        for u in &raw.units {
            if u.display != 1 || u.orders.is_empty() || !self.players.contains(&u.owner) {
                continue;
            }
            for (index, order) in u.orders.iter().enumerate() {
                let Some(&action) = self.catalog.actions.get(&order.ability_id) else {
                    continue;
                };
                let (product, queued) = match action {
                    Action::Place(product) => {
                        let same = construction.iter().any(|(placed, what)| {
                            if u.owner != placed.owner || *what != product {
                                return false;
                            }
                            // Terran add-on targets can be the parent building's
                            // footprint. The new lab/reactor is offset from it.
                            if let (Some(from), Some(pos)) = (&u.pos, &placed.pos)
                                && (self.catalog.products[product].name.ends_with("TechLab")
                                    || self.catalog.products[product].name.ends_with("Reactor"))
                                && (pos.x - from.x).hypot(pos.y - from.y) < 4.0
                            {
                                return true;
                            }
                            if let (Some(target), Some(pos)) = (&order.target, &placed.pos) {
                                return (pos.x - target.x).hypot(pos.y - target.y) < 1.5;
                            }
                            // The gas order often targets the neutral geyser,
                            // which has a different tag from its refinery.
                            order.target_tag == placed.tag || index == 0
                        });
                        if same {
                            continue;
                        }
                        // SCVs may retain a completed construction order for
                        // several frames before their next idle action.
                        if index == 0 && raw.units.iter().any(|placed| {
                            placed.owner == u.owner
                                && self.catalog.units.get(&placed.unit_type) == Some(&product)
                                && (order.target_tag == placed.tag
                                    || matches!((&order.target,&placed.pos),(Some(target),Some(pos))
                                    if (target.x-pos.x).hypot(target.y-pos.y)<1.5))
                        }) {
                            continue;
                        }
                        (product, true)
                    }
                    Action::Produce(product) => {
                        if self.catalog.units.get(&u.unit_type) == Some(&product) {
                            continue;
                        }
                        (product, index > 0 && order.progress <= 0.)
                    }
                };
                self.observe(
                    tick,
                    Slot {
                        owner: u.owner,
                        producer: u.tag,
                        product,
                        queued,
                        lane: 0,
                    },
                    order.progress,
                );
            }
        }
        self.active.retain(|_, index| self.rows[*index].end > tick);
    }

    pub(super) fn append(mut self, bytes: &mut Vec<u8>) {
        if self.overflow || self.rows.is_empty() {
            return;
        }
        self.rows.sort_by_key(|row| (row.start, row.pid));
        let Ok(payload) = serde_json::to_vec(&self.rows) else {
            return;
        };
        if payload.len() > MAX_TAIL || bytes.len() + 8 + payload.len() > cache::MAX_BYTES {
            return;
        }
        bytes.extend_from_slice(b"ORD1");
        bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn unit_data(id: u32, name: &str, ability: u32, building: bool) -> api::UnitData {
        api::UnitData {
            id,
            name: name.into(),
            ability,
            available: true,
            attributes: if building { vec![8] } else { vec![] },
        }
    }
    fn ability(id: u32, name: &str) -> api::Ability {
        api::Ability {
            id,
            link: name.into(),
            ..Default::default()
        }
    }
    fn recorder() -> Recorder {
        Recorder::new(
            api::Catalog {
                units: vec![
                    unit_data(1, "Marine", 8, false),
                    unit_data(2, "BarracksReactor", 9, true),
                    unit_data(3, "Zergling", 10, false),
                    unit_data(4, "SupplyDepotLowered", 11, true),
                ],
                upgrades: vec![api::Upgrade {
                    name: "Stimpack".into(),
                    ability: 12,
                }],
                abilities: vec![
                    ability(8, "BarracksTrain"),
                    ability(9, "BarracksAddOns"),
                    ability(10, "LarvaTrain"),
                    ability(11, "SupplyDepotLower"),
                ],
            },
            &json!({"players":[{"pid":1},{"pid":4}]}),
        )
    }
    fn producer(tag: u64, pid: i32, orders: &[(u32, f32)]) -> api::Unit {
        api::Unit {
            tag,
            owner: pid,
            display: 1,
            build_progress: 1.,
            unit_type: 23,
            orders: orders
                .iter()
                .map(|(ability, progress)| api::UnitOrder {
                    ability_id: *ability,
                    progress: *progress,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }
    fn frame(tick: u32, units: Vec<api::Unit>) -> api::Frame {
        api::Frame {
            tick,
            raw: Some(api::Raw { units }),
        }
    }

    #[test]
    fn reactor_parallel_training_queued_cancel_research_and_eggs() {
        let mut r = recorder();
        r.insert(&frame(
            0,
            vec![
                producer(5, 1, &[(8, 0.7), (8, 0.5), (8, 0.)]),
                producer(6, 1, &[(12, 0.4)]),
                producer(7, 4, &[(10, 0.1)]),
                producer(8, 4, &[(11, 0.)]),
                producer(9, 8, &[(10, 0.1)]),
            ],
        ));
        r.insert(&frame(1, vec![producer(5, 1, &[(8, 0.8), (8, 0.6)])]));
        r.insert(&frame(2, vec![producer(5, 1, &[(8, 0.1)])]));
        assert_eq!(r.rows.len(), 6);
        assert_eq!(
            r.rows
                .iter()
                .filter(|o| o.name == "Marine" && o.end == 2)
                .count(),
            2
        );
        assert!(
            r.rows
                .iter()
                .any(|o| o.queued && o.name == "Marine" && o.end == 1)
        );
        assert!(r.rows.iter().any(|o| o.name == "Marine" && o.start == 2));
        assert!(
            r.rows
                .iter()
                .any(|o| o.name == "Stimpack" && o.kind == Kind::Upgrade && o.pid == 1)
        );
        assert!(
            r.rows
                .iter()
                .any(|o| o.name == "Zergling" && o.count == 2 && o.pid == 4)
        );
        let mut payload = Vec::new();
        r.append(&mut payload);
        assert_eq!(&payload[..4], b"ORD1");
        assert_eq!(
            u32::from_le_bytes(payload[4..8].try_into().unwrap()) as usize,
            payload.len() - 8
        );
        let rows: Value = serde_json::from_slice(&payload[8..]).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 6);
        assert!(!rows.to_string().contains("producer"));
    }
    #[test]
    fn an_addon_and_its_parent_command_are_one_order() {
        let mut r = recorder();
        let mut parent = producer(20, 1, &[(9, 0.)]);
        parent.pos = Some(api::Point { x: 40., y: 100. });
        parent.orders[0].target = parent.pos.clone();
        let mut lab = producer(21, 1, &[]);
        lab.pos = Some(api::Point { x: 42.5, y: 99.5 });
        lab.unit_type = 2;
        lab.build_progress = 0.4;
        r.insert(&frame(0, vec![parent.clone()]));
        r.insert(&frame(1, vec![parent, lab]));
        assert_eq!(r.rows.len(), 2);
        assert!(r.rows[0].queued);
        assert_eq!(r.rows[0].end, r.rows[1].start);
        assert!(!r.rows[1].queued);
        assert_eq!(r.rows[1].kind, Kind::Building);
        assert_eq!(r.rows[1].samples, [1, 400]);
    }
}
