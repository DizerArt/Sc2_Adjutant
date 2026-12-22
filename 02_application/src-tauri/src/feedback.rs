//! Opt-in reports. The destination is part of the build, never a renderer argument.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::LazyLock, time::Duration};
use url::Url;
use uuid::Uuid;
mod attachment;
pub(crate) use attachment::ReplaySlot;

const INVALID: &str = "feedback_invalid";
const NETWORK: &str = "feedback_network";
const MAX_RESPONSE: usize = 512;
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\bsk-[a-z\d_-]{12,}|\bAIza[\w-]{20,}|\bgh[pousr]_[\w-]{20,}|\bgithub_pat_[\w-]{20,}|\bBearer\s+\S{12,}|discord(?:app)?\.com/api/(?:v\d+/)?webhooks/)").unwrap()
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Report {
    request_id: String,
    category: String,
    section: String,
    language: String,
    message: String,
    contact: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    screenshot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replay: Option<attachment::Consent>,
}

fn endpoint() -> Option<Url> {
    Url::parse(env!("ADJUTANT_PUBLIC_FEEDBACK_URL")).ok()
}

pub(crate) fn status(offline: bool) -> &'static str {
    if offline {
        "offline"
    } else if endpoint().is_none() {
        "unconfigured"
    } else {
        "enabled"
    }
}

fn unsafe_text(s: &str, multiline: bool) -> bool {
    s.chars().any(|c| {
        (c.is_control() && !(multiline && matches!(c, '\n' | '\t')))
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

fn validate(payload: Value) -> Result<Report, &'static str> {
    let mut r: Report = serde_json::from_value(payload).map_err(|_| INVALID)?;
    let id = Uuid::parse_str(&r.request_id).map_err(|_| INVALID)?;
    r.message = r.message.trim().replace("\r\n", "\n");
    r.contact = r.contact.trim().to_owned();
    if id.get_version() != Some(uuid::Version::Random)
        || id.get_variant() != uuid::Variant::RFC4122
        || id.to_string() != r.request_id
        || !matches!(r.category.as_str(), "bug" | "idea" | "other")
        || !matches!(
            r.section.as_str(),
            "match" | "opponents" | "maps" | "analysis" | "notes" | "settings" | "info"
        )
        || !matches!(r.language.as_str(), "en" | "ru" | "de")
        || !(3..=1200).contains(&r.message.encode_utf16().count())
        || r.contact.encode_utf16().count() > 100
        || unsafe_text(&r.message, true)
        || unsafe_text(&r.contact, false)
    {
        return Err(INVALID);
    }
    if SECRET.is_match(&r.message) || SECRET.is_match(&r.contact) {
        return Err("feedback_secret");
    }
    if let Some(replay) = &r.replay
        && (!replay.consent || r.screenshot.is_some() || replay.ticket.is_empty())
    {
        return Err("feedback_replay");
    }
    if let Some(encoded) = &r.screenshot {
        const MAX_JPEG: usize = 1024 * 1024;
        if encoded.len() > MAX_JPEG.div_ceil(3) * 4 {
            return Err("feedback_image");
        }
        let bytes = STANDARD.decode(encoded).map_err(|_| "feedback_image")?;
        if bytes.len() > MAX_JPEG
            || !bytes.starts_with(&[0xff, 0xd8, 0xff])
            || !bytes.ends_with(&[0xff, 0xd9])
        {
            return Err("feedback_image");
        }
    }
    Ok(r)
}

pub(crate) async fn send(
    payload: Value,
    offline: bool,
    version: &str,
    slot: &ReplaySlot,
) -> Result<Value, String> {
    if offline {
        return Err("feedback_offline".into());
    }
    let url = endpoint().ok_or("feedback_unconfigured")?;
    let mut report = validate(payload)?;
    if let Some(replay) = &mut report.replay {
        slot.fill(replay)?;
    }
    let ticket = report.replay.as_ref().map(|r| r.ticket.clone());
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| NETWORK)?;
    let result = submit(&client, url, report, version).await?;
    if let Some(ticket) = ticket {
        slot.clear(&ticket);
    }
    Ok(result)
}

async fn submit(
    client: &reqwest::Client,
    url: Url,
    report: Report,
    version: &str,
) -> Result<Value, &'static str> {
    let is_replay = report.replay.is_some();
    // A previous receiver accepts text and screenshots only. On explicit
    // submission, verify support before transmitting any replay bytes.
    if is_replay {
        let response = client
            .get(url.join("/healthz").map_err(|_| NETWORK)?)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| NETWORK)?;
        if response.status().as_u16() != 200 {
            return Err(NETWORK);
        }
        if !response
            .headers()
            .get("x-adjutant-replay")
            .is_some_and(|v| v == "1")
        {
            return Err("feedback_replay_unsupported");
        }
    }
    let mut body = json!(report);
    body["version"] = json!(version);
    let mut response = client
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|_| NETWORK)?;
    match response.status().as_u16() {
        202 => {}
        400 | 413 | 422 if is_replay => return Err("feedback_replay_rejected"),
        400 | 409 => return Err(INVALID),
        413 | 422 => return Err("feedback_image"),
        429 => return Err("feedback_limited"),
        _ => return Err(NETWORK),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err(NETWORK);
        }
        bytes.extend_from_slice(&chunk);
    }
    let receipt: Value = serde_json::from_slice(&bytes).map_err(|_| NETWORK)?;
    if receipt["id"] != report.request_id {
        return Err(NETWORK);
    }
    Ok(json!({ "id": report.request_id }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sample() -> Value {
        json!({
            "requestId": "ca06d211-10f6-4115-b90a-837c7f8a28df", "category": "bug",
            "language": "de", "section": "analysis", "contact": "",
            "message": "  Replays anzeigen\r\nКарта  "
        })
    }

    #[test]
    fn public_destination_is_fixed_at_build_time() {
        use crate::feedback_config::public_endpoint;
        let url = "https://feedback.example.org/v1/feedback";
        assert_eq!(public_endpoint("# no server yet\n"), Some(""));
        assert_eq!(public_endpoint(&format!("# host\n{url}\n")), Some(url));
        for invalid in [
            "http://host/v1/feedback",
            "https://name:secret@host/v1/feedback",
            "https://host/feedback",
            "https://host/v1/feedback?t=1",
            "https://host/v1/feedback#token",
            "https://host/v1/feedback\nhttps://host/v1/feedback",
            "https://discord.com/api/webhooks/1/test",
        ] {
            assert!(public_endpoint(invalid).is_none());
        }
    }

    #[tokio::test]
    async fn isolated_profile_cannot_transmit() {
        assert_eq!(status(true), "offline");
        assert_eq!(
            send(sample(), true, "1.1.11", &ReplaySlot::default())
                .await
                .unwrap_err(),
            "feedback_offline"
        );
    }

    #[test]
    fn only_explicit_feedback_fields_are_accepted() {
        assert_eq!(
            validate(sample()).unwrap().message,
            "Replays anzeigen\nКарта"
        );
        for (field, value) in [
            ("token", json!("x")),
            ("url", json!("https://example.org")),
            ("logs", json!({})),
            ("version", json!("0.0.0")),
            ("requestId", json!("abc")),
            ("message", json!("   ")),
            ("category", json!("status")),
            ("language", json!("xx")),
            ("section", json!("profiles")),
            ("message", json!("a\u{202e}bc")),
            ("message", json!("🐱".repeat(601))),
            ("contact", json!("first\nsecond")),
            ("contact", json!("a".repeat(101))),
        ] {
            let mut payload = sample();
            payload[field] = value;
            assert!(matches!(validate(payload), Err(INVALID)), "field {field}");
        }
        let mut valid = sample();
        valid["message"] = json!("🐱".repeat(600));
        assert!(validate(valid).is_ok());
        for field in ["message", "contact"] {
            let mut valid = sample();
            valid[field] = json!("paste sk-or-example-1234567890123456");
            assert!(matches!(validate(valid), Err("feedback_secret")));
        }
    }

    #[test]
    fn replay_ticket_is_local_and_needs_separate_consent() {
        let slot = ReplaySlot::default();
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("not for sending.SC2Replay");
        let bytes = attachment::synthetic();
        std::fs::write(&path, &bytes).unwrap();
        let selected = slot.pick(&path, None).unwrap();
        for invalid in [
            json!({"ticket":selected["ticket"]}),
            json!({"ticket":selected["ticket"],"consent":false}),
            json!({"ticket":"made-up","consent":true,"data":"raw"}),
            json!({"path":"local-file","consent":true}),
        ] {
            let mut r = sample();
            r["replay"] = invalid;
            assert!(validate(r).is_err());
        }
        let mut r = sample();
        r["replay"] = json!({"ticket":selected["ticket"],"consent":true});
        let mut parsed = validate(r.clone()).unwrap();
        slot.fill(parsed.replay.as_mut().unwrap()).unwrap();
        let body = json!(parsed);
        assert_eq!(
            body["replay"],
            json!({"data":STANDARD.encode(bytes),"consent":true})
        );
        assert!(!body.to_string().contains("not for sending"));
        r["screenshot"] = json!(STANDARD.encode([255u8, 216, 255, 1, 2, 255, 217]));
        assert!(validate(r).is_err());
    }

    #[test]
    fn rejects_unexpected_image_bytes_and_fields() {
        for encoded in [
            json!("not base64"),
            json!("UE5H"),
            json!("x".repeat(1_400_000)),
            json!(["first", "second"]),
        ] {
            let mut r = sample();
            r["screenshot"] = encoded;
            assert!(validate(r).is_err());
        }
        let mut r = sample();
        r["screenshot"] = json!(STANDARD.encode([255u8, 216, 255, 1, 2, 255, 217]));
        assert!(validate(r).unwrap().screenshot.is_some()); // Full pixel validation runs server-side.
    }

    #[tokio::test]
    #[ignore = "requires Node 24+ and npm ci in services/feedback"]
    async fn through_node_receiver() {
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut node = tokio::process::Command::new("node")
            .arg("tests/fixtures/feedback-loopback.mjs")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut fixture = String::new();
        tokio::time::timeout(
            Duration::from_secs(8),
            BufReader::new(node.stdout.take().unwrap()).read_line(&mut fixture),
        )
        .await
        .unwrap()
        .unwrap();
        let fixture: Value = serde_json::from_str(&fixture).unwrap();
        let mut report = sample();
        report["screenshot"] = fixture["screenshot"].clone();
        let url = Url::parse(&format!(
            "http://127.0.0.1:{}/v1/feedback",
            fixture["port"].as_u64().unwrap()
        ))
        .unwrap();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        for _ in 0..2 {
            let receipt = submit(
                &client,
                url.clone(),
                validate(report.clone()).unwrap(),
                "1.1.11",
            )
            .await
            .unwrap();
            assert_eq!(receipt["id"], sample()["requestId"]);
        }
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("private-path.SC2Replay");
        std::fs::write(&path, attachment::synthetic()).unwrap();
        let slot = ReplaySlot::default();
        let picked = slot.pick(&path, None).unwrap();
        let mut replay = sample();
        replay["requestId"] = json!("da06d211-10f6-4115-b90a-837c7f8a28df");
        replay["message"] = json!("AI Coach rating=missed topics=opening\nZwei Kasernen");
        replay["replay"] = json!({"ticket":picked["ticket"],"consent":true});
        for _ in 0..2 {
            let mut parsed = validate(replay.clone()).unwrap();
            slot.fill(parsed.replay.as_mut().unwrap()).unwrap();
            let receipt = submit(&client, url.clone(), parsed, "2.0.0").await.unwrap();
            assert_eq!(receipt["id"], replay["requestId"]);
        }
        drop(node.stdin.take());
        let status = tokio::time::timeout(Duration::from_secs(8), node.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
    }

    #[tokio::test]
    async fn legacy_service_only_receives_a_capability_check_for_replays() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "http://{}/v1/feedback",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let mut end = 0;
            while !request[..end].windows(4).any(|s| s == b"\r\n\r\n") {
                let n = socket.read(&mut request[end..]).await.unwrap();
                assert!(n > 0);
                end += n;
            }
            let headers = String::from_utf8_lossy(&request[..end]);
            assert!(headers.starts_with("GET /healthz HTTP/1.1\r\n"));
            assert!(headers.ends_with("\r\n\r\n"));
            assert!(!headers.contains("private"));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").await.unwrap();
        });
        let mut report = validate(sample()).unwrap();
        report.replay = Some(attachment::Consent {
            ticket: "private".into(),
            consent: true,
            data: STANDARD.encode(attachment::synthetic()),
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        assert_eq!(
            submit(&client, url, report, "2.0.0").await,
            Err("feedback_replay_unsupported")
        );
        mock.await.unwrap();
    }

    async fn local_reply(status: u16, body: &str) -> Result<Value, &'static str> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "http://{}/v1/feedback",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let response = format!(
            "HTTP/1.1 {status} Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = vec![0; 4096];
            let mut end = 0;
            loop {
                let read = socket.read(&mut bytes[end..]).await.unwrap();
                assert!(read > 0);
                end += read;
                let Some(split) = bytes[..end].windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&bytes[..split]).to_ascii_lowercase();
                assert!(headers.starts_with("post /v1/feedback http/1.1"));
                assert!(!headers.contains("authorization:"));
                let length: usize = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                if end < split + 4 + length {
                    continue;
                }
                let actual: Value = serde_json::from_slice(&bytes[split + 4..end]).unwrap();
                let mut expected = sample();
                expected["version"] = json!("1.1.11");
                expected["message"] = json!("Replays anzeigen\nКарта");
                assert_eq!(actual, expected);
                break;
            }
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let result = submit(&client, url, validate(sample()).unwrap(), "1.1.11").await;
        mock.await.unwrap();
        result
    }

    #[tokio::test]
    async fn sender_checks_status_bounded_receipt_and_matching_id() {
        let id = sample()["requestId"].clone();
        let body = json!({"id": id, "extra": "should not return"}).to_string();
        assert_eq!(local_reply(202, &body).await.unwrap(), json!({"id": id}));
        assert_eq!(local_reply(202, "{}").await, Err(NETWORK));
        assert_eq!(
            local_reply(202, &format!("{body}{}", " ".repeat(600))).await,
            Err(NETWORK)
        );
        assert_eq!(local_reply(429, "").await, Err("feedback_limited"));
        assert_eq!(local_reply(413, "").await, Err("feedback_image"));
        assert_eq!(local_reply(503, &body).await, Err(NETWORK));
    }
}
