//! Shared with build.rs. Never embed raw config, comments or a Discord webhook in a client.
use url::Url;

// A blank file selects manual copy. Invalid non-empty configuration stops the build.
pub fn public_endpoint(config: &str) -> Option<&str> {
    let mut lines = config
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'));
    let Some(line) = lines.next() else {
        return Some("");
    };
    let url = Url::parse(line).ok()?;
    (lines.next().is_none()
        && url.scheme() == "https"
        && url.domain().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/v1/feedback"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.as_str() == line)
        .then_some(line)
}
