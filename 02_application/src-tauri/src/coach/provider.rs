//! Only the native client chooses destinations and headers. A model slug
//! supplied by the router catalog is a JSON value, never a URL or hostname.
#[cfg(feature = "desktop")]
use super::INVALID;
use super::{Model, Provider, model, rows};
use Provider::*;
use reqwest::{Client, RequestBuilder, header::HeaderValue};
use serde_json::{Value, json};
use std::time::Duration;

#[cfg(feature = "desktop")]
const ROUTER_CATALOG: &str = "https://openrouter.ai/api/v1/models";
const UNAVAILABLE: &str = "coach_unavailable";
const NETWORK: &str = "coach_network";

fn client(timeout: u64) -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|_| NETWORK.into())
}

fn authenticate(
    req: RequestBuilder,
    provider: Provider,
    key: &[u8],
) -> Result<RequestBuilder, String> {
    match provider {
        Anthropic | Gemini => {
            let mut secret = HeaderValue::from_bytes(key).map_err(|_| "key_locked")?;
            secret.set_sensitive(true);
            if provider == Anthropic {
                Ok(req
                    .header("anthropic-version", "2023-06-01")
                    .header("x-api-key", secret))
            } else {
                Ok(req.header("x-goog-api-key", secret))
            }
        }
        _ => Ok(req.bearer_auth(std::str::from_utf8(key).map_err(|_| "key_locked")?)),
    }
}

// Use the common subset for servers that reject array bounds or numeric
// constraints. The original validator remains authoritative for all answers.
fn portable(node: &mut Value, provider: Provider) {
    let Value::Object(spec) = node else { return };
    let mut hints = Vec::new();
    if matches!(provider, Anthropic | Kimi | OpenRouter) {
        for (field, description) in [
            ("minimum", "minimum"),
            ("maximum", "maximum"),
            ("minItems", "minimum items"),
            ("maxItems", "maximum items"),
        ] {
            if let Some(value) = spec.remove(field) {
                hints.push(format!("{description} {value}"))
            }
        }
        if spec.get("type").is_some_and(|ty| ty.is_array()) {
            let types = spec.remove("type").unwrap();
            spec.insert(
                "anyOf".into(),
                Value::Array(rows(&types).iter().map(|ty| json!({"type":ty})).collect()),
            );
        }
    }
    if matches!(provider, Gemini | OpenRouter)
        && spec
            .get("enum")
            .is_some_and(|v| rows(v).iter().any(Value::is_number))
    {
        hints.push(format!(
            "Use one of these numbers: {}",
            spec.remove("enum").unwrap()
        ));
    }
    if !hints.is_empty() {
        spec.insert("description".into(), json!(hints.join(", ")));
    }
    if let Some(fields) = spec.get_mut("properties").and_then(Value::as_object_mut) {
        for child in fields.values_mut() {
            portable(child, provider)
        }
    }
    if let Some(item) = spec.get_mut("items") {
        portable(item, provider)
    }
}

fn payload(request: &Value, model: &Model) -> Value {
    if model.provider == OpenAi {
        return request.clone();
    }
    let mut schema = request["text"]["format"]["schema"].clone();
    portable(&mut schema, model.provider);
    let system = &request["instructions"];
    let input = &request["input"];
    let remote = model.remote_id();
    // Thinking models may need space for reasoning before the final JSON.
    let cap = request["max_output_tokens"].as_u64().unwrap_or(8000);
    let tokens = if cap < 2000 { 4096 } else { cap + 6000 };
    let tokens = if model.provider == OpenRouter {
        tokens.min(16384)
    } else {
        tokens
    };
    match model.provider {
        Anthropic => json!({"model":remote,"max_tokens":tokens,"system":system,
            "messages":[{"role":"user","content":input}],
            "output_config":{"format":{"type":"json_schema","schema":schema}}}),
        Gemini => json!({"systemInstruction":{"parts":[{"text":system}]},
            "contents":[{"role":"user","parts":[{"text":input}]}],
            "generationConfig":{"maxOutputTokens":tokens,"responseMimeType":"application/json","responseJsonSchema":schema,
                "thinkingConfig":{"thinkingLevel":"LOW"}}}),
        Kimi | Qwen | OpenRouter => {
            let mut body = json!({"model":remote,"max_tokens":tokens,"stream":false,
                "messages":[{"role":"system","content":system},{"role":"user","content":input}],
                "response_format":{"type":"json_schema","json_schema":{"name":request["text"]["format"]["name"],"strict":true,"schema":schema}}});
            match model.provider {
                Qwen => body["enable_thinking"] = json!(false),
                Kimi => body["reasoning_effort"] = json!("low"),
                OpenRouter => {
                    body["provider"] = json!({"require_parameters":true,"allow_fallbacks":false})
                }
                _ => unreachable!(),
            }
            body
        }
        OpenAi => unreachable!(),
    }
}

pub(super) fn outbound(request: &Value, key: &[u8]) -> Result<RequestBuilder, String> {
    let model = model::find(request["model"].as_str().ok_or("coach_model")?)?;
    let url = match model.provider {
        OpenAi => "https://api.openai.com/v1/responses".into(),
        Anthropic => "https://api.anthropic.com/v1/messages".into(),
        Gemini => format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent",
            model.remote_id()
        ),
        Kimi => "https://api.moonshot.ai/v1/chat/completions".into(),
        Qwen => "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions".into(),
        OpenRouter => "https://openrouter.ai/api/v1/chat/completions".into(),
    };
    Ok(authenticate(client(180)?.post(url), model.provider, key)?.json(&payload(request, &model)))
}

// Never treat reasoning, safety refusals or truncated JSON as coaching advice.
pub(super) fn completion(response: &Value) -> Option<String> {
    if response["status"] == "completed" {
        return rows(&response["output"])
            .iter()
            .filter(|item| item["type"] == "message")
            .flat_map(|item| rows(&item["content"]))
            .find(|item| item["type"] == "output_text")?["text"]
            .as_str()
            .map(str::to_owned);
    }
    let parts = |items: &Value, kind: Option<&str>| {
        let mut text = String::new();
        for part in rows(items) {
            if part["thought"] == true || kind.is_some_and(|ty| part["type"] != ty) {
                continue;
            }
            if let Some(s) = part["text"].as_str() {
                text.push_str(s)
            }
        }
        (!text.is_empty()).then_some(text)
    };
    if response["stop_reason"] == "end_turn" {
        return parts(&response["content"], Some("text"));
    }
    let candidate = &response["candidates"][0];
    if candidate["finishReason"] == "STOP" {
        return parts(&candidate["content"]["parts"], None);
    }
    let first = &response["choices"][0];
    if first["finish_reason"] == "stop" && first["message"]["refusal"].is_null() {
        return first["message"]["content"].as_str().map(str::to_owned);
    }
    None
}

#[cfg(feature = "desktop")]
async fn receive(req: RequestBuilder, limit: usize, probe: bool) -> Result<Value, String> {
    let mut response = req.send().await.map_err(|_| NETWORK)?;
    match response.status().as_u16() {
        400 | 422 => return Err(if probe { "coach_auth" } else { "coach_format" }.into()),
        402 => return Err("coach_funds".into()),
        403 if probe => return Err("coach_access".into()),
        404 | 405 if probe => return Err("coach_probe".into()),
        code => super::check_status(code)?,
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() + chunk.len() > limit {
            return Err(INVALID.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID.into())
}

#[cfg(feature = "desktop")]
pub(super) async fn send(store: &crate::storage::Store, body: &Value) -> Result<Value, String> {
    let model = model::available(store, body["model"].as_str().ok_or("coach_model")?)?;
    let req = outbound(body, &crate::credentials::load(store, model.provider)?)?;
    receive(req, 1024 * 1024, false).await
}

fn probe(provider: Provider, key: &[u8]) -> Result<RequestBuilder, String> {
    let url = match provider {
        OpenAi => "https://api.openai.com/v1/models",
        Anthropic => "https://api.anthropic.com/v1/models",
        Gemini => "https://generativelanguage.googleapis.com/v1beta/models",
        Kimi => "https://api.moonshot.ai/v1/models",
        Qwen => "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        OpenRouter => "https://openrouter.ai/api/v1/key",
    };
    authenticate(client(20)?.get(url), provider, key)
}

fn probe_summary(provider: Provider, reply: &Value) -> Result<Value, String> {
    if provider == OpenRouter {
        let data = &reply["data"];
        let amount = |field: &str| data[field].as_f64().filter(|n| *n >= 0.0);
        if amount("usage").is_none() {
            return Err("coach_probe".into());
        }
        return Ok(
            json!({"spent":amount("usage"),"today":amount("usage_daily"),
            "month":amount("usage_monthly"),"limitRemaining":amount("limit_remaining")}),
        );
    }
    if !reply[if provider == Gemini { "models" } else { "data" }].is_array() {
        return Err("coach_probe".into());
    }
    Ok(json!({}))
}

#[cfg(feature = "desktop")]
pub(crate) async fn check_key(
    store: &crate::storage::Store,
    provider: Provider,
) -> Result<Value, String> {
    let request = probe(provider, &crate::credentials::load(store, provider)?)?;
    let reply = receive(request, 2 * 1024 * 1024, true).await?;
    probe_summary(provider, &reply)
}

fn catalog_entries(reply: &Value) -> Result<Vec<model::RouterChoice>, String> {
    let mut models = rows(&reply["data"])
        .iter()
        .filter(|r| {
            let supports =
                |field: &str| rows(&r["supported_parameters"]).iter().any(|v| v == field);
            r["context_length"].as_u64().is_some_and(|n| n >= 65536)
                && r["top_provider"]["max_completion_tokens"]
                    .as_u64()
                    .is_none_or(|n| n >= 16384)
                && rows(&r["architecture"]["output_modalities"]) == [json!("text")]
                && supports("structured_outputs")
                && supports("max_tokens")
        })
        .filter_map(|r| {
            let slug = r["id"].as_str().filter(|id| model::router_slug(id))?;
            let raw = |field: &str| {
                let v = &r["pricing"][field];
                v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok())
            };
            // OpenRouter marks meta-routers with a pair of -1 rates. They
            // could silently choose a different model from one run to the next.
            if raw("prompt") == Some(-1.) && raw("completion") == Some(-1.) {
                return None;
            }
            let price = |field: &str| {
                let per_token = raw(field)?;
                (0.0..=1.0).contains(&per_token).then_some(per_token * 1e6)
            };
            Some(model::RouterChoice {
                id: format!("openrouter:{slug}"),
                input: price("prompt"),
                output: price("completion"),
                cached: price("input_cache_read"),
            })
        })
        .collect::<Vec<_>>();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    models.truncate(1000);
    if models.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    Ok(models)
}

#[cfg(feature = "desktop")]
pub(crate) async fn refresh(store: &crate::storage::Store) -> Result<usize, String> {
    // Public discovery never includes an authorization header or replay data.
    let catalog = receive(client(20)?.get(ROUTER_CATALOG), 8 * 1024 * 1024, false).await?;
    let models = catalog_entries(&catalog)?;
    store.save_router_catalog(&models)?;
    Ok(models.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coach::{prepare, tests::example};
    use crate::storage::Store;
    #[test]
    fn header_is_redacted_and_every_destination_is_owned_by_the_provider() {
        let secret = "sk-test-fake-credential-for-request-builder";
        for (id, host, header) in [
            ("gpt-6-luna", "api.openai.com", "authorization"),
            ("gpt-6.3-astra", "api.openai.com", "authorization"),
            (
                "openrouter:openai/gpt-6.3-astra",
                "openrouter.ai",
                "authorization",
            ),
            (
                "anthropic:claude-sonnet-5-5",
                "api.anthropic.com",
                "x-api-key",
            ),
            (
                "gemini:gemini-3.8-flash",
                "generativelanguage.googleapis.com",
                "x-goog-api-key",
            ),
            (
                "qwen:qwen3.8-flash",
                "dashscope-intl.aliyuncs.com",
                "authorization",
            ),
            ("kimi:kimi-k3", "api.moonshot.ai", "authorization"),
            (
                "openrouter:qwen/qwen3.8-flash",
                "openrouter.ai",
                "authorization",
            ),
        ] {
            let m = model::find(id).unwrap();
            let req = prepare(&example(), 3, "ru", &m).unwrap().request;
            let post = outbound(&req, secret.as_bytes()).unwrap().build().unwrap();
            let get = probe(m.provider, secret.as_bytes())
                .unwrap()
                .build()
                .unwrap();
            assert!(get.body().is_none());
            assert_eq!(get.method(), reqwest::Method::GET);
            for r in [&get, &post] {
                assert_eq!(r.url().host_str(), Some(host));
                assert_eq!(r.url().scheme(), "https");
                assert!(r.url().query().is_none());
                assert!(r.headers()[header].is_sensitive());
                assert!(r.headers()[header].to_str().unwrap().ends_with(secret));
                assert!(!format!("{r:?}").contains(secret));
            }
            let bytes = post.body().unwrap().as_bytes().unwrap();
            let body: Value = serde_json::from_slice(bytes).unwrap();
            assert!(!body.to_string().contains(secret));
            let (prompt, game, schema) = match m.provider {
                OpenAi => (
                    &body["instructions"],
                    &body["input"],
                    &body["text"]["format"]["schema"],
                ),
                Anthropic => (
                    &body["system"],
                    &body["messages"][0]["content"],
                    &body["output_config"]["format"]["schema"],
                ),
                Gemini => (
                    &body["systemInstruction"]["parts"][0]["text"],
                    &body["contents"][0]["parts"][0]["text"],
                    &body["generationConfig"]["responseJsonSchema"],
                ),
                _ => (
                    &body["messages"][0]["content"],
                    &body["messages"][1]["content"],
                    &body["response_format"]["json_schema"]["schema"],
                ),
            };
            assert_eq!(*prompt, req["instructions"]);
            assert_eq!(*game, req["input"]);
            assert!(schema["properties"]["optimization"]["properties"]["variants"].is_object());
            if m.provider == Gemini {
                assert!(post.url().path().contains(m.remote_id()))
            } else {
                assert_eq!(body["model"], m.remote_id());
            }
            if m.provider == OpenRouter {
                assert_eq!(body["provider"]["allow_fallbacks"], false);
            }
            if id == "gpt-6.3-astra" {
                assert_eq!(body["store"], false);
                assert_eq!(body["reasoning"]["effort"], "low");
                assert_eq!(body["text"]["format"]["strict"], true);
                assert_eq!(body["service_tier"], "default");
            }
        }
    }

    #[test]
    fn only_billable_text_and_complete_results_are_accepted() {
        let text = r#"{"suggestions":[]}"#;
        for packet in [
            json!({"stop_reason":"end_turn","content":[{"type":"thinking","text":"ignored"},{"type":"text","text":text}]}),
            json!({"candidates":[{"finishReason":"STOP","content":{"parts":[{"thought":true,"text":"ignored"},{"text":text}]}}]}),
            json!({"choices":[{"finish_reason":"stop","message":{"reasoning_content":"ignored","content":text}}]}),
        ] {
            assert_eq!(completion(&packet).as_deref(), Some(text));
        }
        for packet in [
            json!({"stop_reason":"max_tokens","content":[{"type":"text","text":text}]}),
            json!({"candidates":[{"finishReason":"SAFETY","content":{"parts":[{"text":text}]}}]}),
            json!({"choices":[{"finish_reason":"stop","message":{"refusal":"blocked","content":text}}]}),
        ] {
            assert!(completion(&packet).is_none());
        }
    }

    #[test]
    fn catalog_is_bounded_and_only_contains_supported_text_models() {
        let item = |id: &str| {
            json!({"id":id,"supported_parameters":["max_tokens","structured_outputs"],
            "context_length":128000,"architecture":{"output_modalities":["text"]}})
        };
        let mut bad = item("company/unstructured");
        bad["supported_parameters"] = json!(["reasoning"]);
        let mut router = item("publisher/anything");
        router["pricing"] = json!({"prompt":-1, "completion":"-1"});
        let mut priced = item("google/example");
        priced["pricing"] =
            json!({"prompt":"0.000002","completion":0.00001,"input_cache_read":"-1"});
        let mut free = item("qwen/example:free");
        free["pricing"] = json!({"prompt":"0","completion":"0","input_cache_read":"NaN"});
        let ids = catalog_entries(&json!({"data":[priced,item("google/example"),item("google/example:batch"),
            free,router,item("openrouter/auto"),item("ftp://remote"),item("../../other"),item("org/no\nkeys"),bad]})).unwrap();
        assert_eq!(ids.len(), 2);
        assert_eq!(ids[0].id, "openrouter:google/example");
        assert_eq!(ids[1].id, "openrouter:qwen/example:free");
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(tmp.path().into()).unwrap();
        assert!(model::available(&db, &ids[0].id).is_err());
        for id in model::ROUTER_STARTERS {
            assert!(model::available(&db, id).is_ok())
        }
        db.save_router_catalog(&ids).unwrap();
        assert!(model::available(&db, &ids[0].id).is_ok());
        let choices = super::super::preferences(&db).unwrap();
        let added = &choices["models"].as_array().unwrap()[model::MODELS.len()..];
        assert_eq!(added[0]["input"], 2.);
        assert_eq!(added[0]["output"], 10.);
        assert!(added[0]["cached"].is_null());
        assert_eq!(added[1]["input"], 0.);
        assert_eq!(added[1]["id"], ids[1].id);
        assert!(added[1]["cached"].is_null());
        assert!(model::available(&db, model::ROUTER_STARTERS[0]).is_err());
        assert!(model::find("gemini:../../bad").is_err());
        assert!(Provider::parse("https://example.com").is_err());
        assert_eq!(model::PROVIDERS.len(), 6);
    }

    #[test]
    fn key_status_never_returns_labels_or_sensitive_metadata() {
        let reply=probe_summary(OpenRouter,&json!({"data":{"usage":1.2,"usage_daily":0.5,"limit_remaining":7.8,"label":"confidential","secret":"sensitive"}})).unwrap();
        assert_eq!(
            reply,
            json!({"spent":1.2,"today":0.5,"month":null,"limitRemaining":7.8})
        );
        assert!(probe_summary(Gemini, &json!({"error":"private"})).is_err());
    }

    #[cfg(feature = "desktop")]
    #[tokio::test]
    #[ignore = "GET the public OpenRouter model list, without credentials or game data"]
    async fn live_public_catalog() {
        let folder = tempfile::tempdir().unwrap();
        let store = Store::open(folder.path().into()).unwrap();
        let count = refresh(&store).await.unwrap();
        let ids = store.router_catalog().unwrap();
        let priced = ids
            .iter()
            .filter(|v| v.input.is_some() && v.output.is_some())
            .count();
        println!("Compatible public entries: {count}, with base text rates: {priced}");
        assert!(priced > 0);
        assert_eq!(count, ids.len());
        assert!(ids.iter().all(|v| model::available(&store, &v.id).is_ok()));
        for id in model::ROUTER_STARTERS {
            assert!(ids.iter().any(|v| v.id == *id), "{id}");
        }
    }
}
