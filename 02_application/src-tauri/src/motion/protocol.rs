//! Minimal, read-only subset of Blizzard's s2client-proto sc2api.proto,
//! raw.proto and common.proto. Unknown fields (actions, image layers,
//! chat, names etc.) are skipped by the protobuf decoder.
use prost::Message;

#[derive(Clone, Message)]
pub struct Empty {}

#[derive(Clone, Message)]
pub struct Request {
    #[prost(message, optional, tag = "13")]
    pub data: Option<DataRequest>,
    #[prost(message, optional, tag = "19")]
    pub ping: Option<Empty>,
    #[prost(message, optional, tag = "4")]
    pub start: Option<Start>,
    #[prost(message, optional, tag = "10")]
    pub observation: Option<Observe>,
    #[prost(message, optional, tag = "12")]
    pub step: Option<Step>,
    #[prost(message, optional, tag = "8")]
    pub quit: Option<Empty>,
}
#[derive(Clone, Message)]
pub struct Start {
    #[prost(bytes = "vec", tag = "5")]
    pub replay_data: Vec<u8>,
    #[prost(int32, required, tag = "2")]
    pub observed_player_id: i32,
    #[prost(message, required, tag = "3")]
    pub options: Options,
    #[prost(bool, tag = "4")]
    pub disable_fog: bool,
}
#[derive(Clone, Message)]
pub struct Options {
    #[prost(bool, tag = "1")]
    pub raw: bool,
    #[prost(bool, tag = "5")]
    pub show_cloaked: bool,
    #[prost(bool, tag = "9")]
    pub show_burrowed_shadows: bool,
}
#[derive(Clone, Message)]
pub struct Observe {
    #[prost(bool, tag = "1")]
    pub disable_fog: bool,
}
#[derive(Clone, Message)]
pub struct Step {
    #[prost(uint32, tag = "1")]
    pub count: u32,
}
#[derive(Clone, Message)]
pub struct Response {
    #[prost(message, optional, tag = "13")]
    pub data: Option<Catalog>,
    #[prost(message, optional, tag = "19")]
    pub ping: Option<Ping>,
    #[prost(message, optional, tag = "4")]
    pub start: Option<Started>,
    #[prost(message, optional, tag = "10")]
    pub observation: Option<Observed>,
    #[prost(message, optional, tag = "12")]
    pub step: Option<Empty>,
    #[prost(uint32, tag = "99")]
    pub status: u32,
}
#[derive(Clone, Message)]
pub struct Ping {
    #[prost(string, tag = "2")]
    pub data_version: String,
    #[prost(uint32, tag = "4")]
    pub base_build: u32,
}
#[derive(Clone, Message)]
pub struct Started {
    #[prost(uint32, tag = "1")]
    pub error: u32,
}
#[derive(Clone, Message)]
pub struct Observed {
    #[prost(message, optional, tag = "3")]
    pub frame: Option<Frame>,
}
#[derive(Clone, Message)]
pub struct Frame {
    #[prost(uint32, tag = "9")]
    pub tick: u32,
    #[prost(message, optional, tag = "5")]
    pub raw: Option<Raw>,
}
#[derive(Clone, Message)]
pub struct Raw {
    #[prost(message, repeated, tag = "2")]
    pub units: Vec<Unit>,
}
#[derive(Clone, Message)]
pub struct Unit {
    #[prost(uint32, tag = "1")]
    pub display: u32,
    #[prost(uint64, tag = "3")]
    pub tag: u64,
    #[prost(uint32, tag = "4")]
    pub unit_type: u32,
    #[prost(float, tag = "9")]
    pub build_progress: f32,
    #[prost(message, repeated, tag = "22")]
    pub orders: Vec<UnitOrder>,
    #[prost(int32, tag = "5")]
    pub owner: i32,
    #[prost(message, optional, tag = "6")]
    pub pos: Option<Point>,
    #[prost(message, repeated, tag = "24")]
    pub passengers: Vec<Passenger>,
}
#[derive(Clone, Message)]
pub struct Point {
    #[prost(float, tag = "1")]
    pub x: f32,
    #[prost(float, tag = "2")]
    pub y: f32,
}
#[derive(Clone, Message)]
pub struct Passenger {
    #[prost(uint64, tag = "1")]
    pub tag: u64,
}

#[derive(Clone, Message)]
pub struct UnitOrder {
    #[prost(message, optional, tag = "2")]
    pub target: Option<Point>,
    #[prost(uint64, tag = "3")]
    pub target_tag: u64,
    #[prost(uint32, tag = "1")]
    pub ability_id: u32,
    #[prost(float, tag = "4")]
    pub progress: f32,
}

#[derive(Clone, Message)]
pub struct DataRequest {
    #[prost(bool, tag = "1")]
    pub abilities: bool,
    #[prost(bool, tag = "2")]
    pub units: bool,
    #[prost(bool, tag = "3")]
    pub upgrades: bool,
}
#[derive(Clone, Message)]
pub struct Catalog {
    #[prost(message, repeated, tag = "1")]
    pub abilities: Vec<Ability>,
    #[prost(message, repeated, tag = "2")]
    pub units: Vec<UnitData>,
    #[prost(message, repeated, tag = "3")]
    pub upgrades: Vec<Upgrade>,
}
#[derive(Clone, Message)]
pub struct Ability {
    #[prost(uint32, tag = "1")]
    pub id: u32,
    #[prost(string, tag = "2")]
    pub link: String,
    #[prost(uint32, tag = "3")]
    pub index: u32,
    #[prost(string, tag = "4")]
    pub button: String,
}
#[derive(Clone, Message)]
pub struct UnitData {
    #[prost(uint32, tag = "1")]
    pub id: u32,
    #[prost(string, tag = "2")]
    pub name: String,
    #[prost(bool, tag = "3")]
    pub available: bool,
    #[prost(int32, repeated, tag = "8")]
    pub attributes: Vec<i32>,
    #[prost(uint32, tag = "15")]
    pub ability: u32,
}
#[derive(Clone, Message)]
pub struct Upgrade {
    #[prost(string, tag = "2")]
    pub name: String,
    #[prost(uint32, tag = "6")]
    pub ability: u32,
}
