pub mod analysis;
#[cfg(any(feature = "desktop", test))]
mod coach;
#[cfg(any(feature = "desktop", test))]
mod credentials;
pub mod domain;
#[cfg(any(feature = "desktop", test))]
mod feedback;
#[cfg(test)]
mod feedback_config;
mod latest_replay;
pub mod map_background;
#[cfg(any(feature = "desktop", test))]
mod match_build;
#[cfg(windows)]
mod motion;
pub mod postmatch;
pub mod replay;
mod reveal;
pub mod runtime;
pub mod storage;

#[cfg(feature = "desktop")]
mod shell;
#[cfg(feature = "desktop")]
mod updater;
#[cfg(feature = "desktop")]
mod window_mode;

#[cfg(feature = "desktop")]
pub use shell::run;
