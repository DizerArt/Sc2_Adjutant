//! Model IDs are stable local identities. Keep legacy OpenAI IDs for stored reviews.
//! Standard text prices in USD / 1M tokens. Sources and tariff
//! assumptions are listed in docs/compose/ANALYSIS.md. Past costs are never repriced.
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Provider {
    OpenAi,
    Anthropic,
    Gemini,
    Kimi,
    Qwen,
    OpenRouter,
}
use Provider::*;
pub(crate) const PROVIDERS: [Provider; 6] = [OpenAi, Anthropic, Gemini, Kimi, Qwen, OpenRouter];

impl Provider {
    pub(crate) fn parse(id: &str) -> Result<Self, String> {
        PROVIDERS
            .into_iter()
            .find(|p| p.id() == id)
            .ok_or_else(|| "coach_provider".into())
    }
    pub(crate) fn id(self) -> &'static str {
        match self {
            OpenAi => "openai",
            Anthropic => "anthropic",
            Gemini => "gemini",
            Kimi => "kimi",
            Qwen => "qwen",
            OpenRouter => "openrouter",
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Model<'a> {
    pub id: &'a str,
    label: &'a str,
    pub provider: Provider,
    input: f64,
    cached: f64,
    output: f64,
}

const fn direct(
    provider: Provider,
    id: &'static str,
    label: &'static str,
    input: f64,
    cached: f64,
    output: f64,
) -> Model<'static> {
    Model {
        provider,
        id,
        label,
        input,
        cached,
        output,
    }
}
pub(super) const MODELS: &[Model<'static>] = &[
    direct(OpenAi, "gpt-5.4-mini", "GPT-5.4 mini", 0.75, 0.075, 4.50),
    direct(OpenAi, "gpt-6-luna", "GPT-6 Luna", 0.10, 0.01, 0.50),
    direct(OpenAi, "gpt-6.1-terra", "GPT-6.1 Terra", 1.00, 0.05, 5.00),
    direct(OpenAi, "gpt-6.2-sol", "GPT-6.2 Sol", 2.00, 0.10, 10.00),
    direct(OpenAi, "gpt-6.3-astra", "GPT-6.3 Astra", 8.00, 0.40, 40.00),
    direct(
        Anthropic,
        "anthropic:claude-haiku-5-5",
        "Claude Haiku 5.5",
        0.10,
        0.01,
        0.50,
    ),
    direct(
        Anthropic,
        "anthropic:claude-sonnet-5-5",
        "Claude Sonnet 5.5",
        2.,
        0.1,
        10.,
    ),
    direct(
        Anthropic,
        "anthropic:claude-opus-5-5",
        "Claude Opus 5.5",
        4.,
        0.2,
        20.,
    ),
    direct(
        Gemini,
        "gemini:gemini-3.5-flash-lite",
        "Gemini 3.5 Flash-Lite",
        0.30,
        0.03,
        2.50,
    ),
    direct(
        Gemini,
        "gemini:gemini-3.8-flash",
        "Gemini 3.8 Flash",
        1.50,
        0.15,
        7.50,
    ),
    direct(
        Gemini,
        "gemini:gemini-3.1-pro-preview",
        "Gemini 3.1 Pro Preview",
        2.,
        0.2,
        12.,
    ),
    direct(Kimi, "kimi:kimi-k3.1-pro", "Kimi K3.1 Pro", 2., 0.2, 10.),
    direct(Kimi, "kimi:kimi-k3", "Kimi K3", 3., 0.3, 15.),
    direct(Qwen, "qwen:qwen3.7-plus", "Qwen 3.7 Plus", 0.4, 0.08, 1.6),
    direct(
        Qwen,
        "qwen:qwen3.8-flash",
        "Qwen 3.8 Flash",
        0.15,
        0.03,
        0.47,
    ),
];

// A compact starter list works without discovery. Only explicitly refreshed
// OpenRouter IDs may extend it. Catalog rates are display hints only.
pub(super) const ROUTER_STARTERS: &[&str] = &[
    "openrouter:anthropic/claude-sonnet-5.5",
    "openrouter:anthropic/claude-haiku-5.5",
    "openrouter:anthropic/claude-opus-5.5",
    "openrouter:google/gemini-3.8-flash",
    "openrouter:google/gemini-3.5-flash-lite",
    "openrouter:moonshotai/kimi-k3.1-pro",
    "openrouter:moonshotai/kimi-k3",
    "openrouter:qwen/qwen3.7-plus",
    "openrouter:qwen/qwen3.8-flash",
    "openrouter:openai/gpt-6-luna",
    "openrouter:openai/gpt-6.1-terra",
    "openrouter:openai/gpt-6.3-astra",
];

pub(super) fn router_slug(id: &str) -> bool {
    id.len() <= 120
        && id.split_once('/').is_some_and(|(author, model)| {
            // Explicitly listed free variants are fixed models too. Routing
            // and other transformations selected with ':' are not accepted.
            let model = model.strip_suffix(":free").unwrap_or(model);
            !matches!(author, "openrouter" | "auto")
                && [author, model].iter().all(|v| {
                    v.starts_with(|c: char| c.is_ascii_alphanumeric())
                        && v.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                        && !v.contains("..")
                })
        })
}

pub(super) fn find(id: &str) -> Result<Model<'_>, String> {
    if let Some(label) = id
        .strip_prefix("openrouter:")
        .filter(|slug| router_slug(slug))
    {
        return Ok(Model {
            id,
            label,
            provider: OpenRouter,
            input: 0.,
            cached: 0.,
            output: 0.,
        });
    }
    MODELS
        .iter()
        .find(|m| m.id == id)
        .copied()
        .ok_or_else(|| "coach_model".into())
}

// Catalog prices are per million tokens. They never enter the spending
// ledger: the actual routed endpoint, pricing tier and cache use can differ.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct RouterChoice {
    pub id: String,
    pub input: Option<f64>,
    pub cached: Option<f64>,
    pub output: Option<f64>,
}

impl RouterChoice {
    pub(super) fn view(&self) -> Value {
        json!({"id":self.id,"label":self.id.trim_start_matches("openrouter:"),
            "provider":OpenRouter.id(),"input":self.input,"cached":self.cached,"output":self.output})
    }
}

// Once refreshed, respect retirements in the live catalog. Previously saved
// responses remain accessible by ID even if the model has been delisted.
pub(super) fn router_choices(store: &crate::storage::Store) -> Result<Vec<RouterChoice>, String> {
    let ids = store.router_catalog()?;
    if ids.is_empty() {
        return Ok(ROUTER_STARTERS
            .iter()
            .map(|id| RouterChoice {
                id: id.to_string(),
                ..Default::default()
            })
            .collect());
    }
    let mut ids: Vec<_> = ids
        .into_iter()
        .filter(|entry| {
            entry
                .id
                .strip_prefix("openrouter:")
                .is_some_and(router_slug)
        })
        .take(1000)
        .collect();
    ids.sort_by_key(|entry| {
        ROUTER_STARTERS
            .iter()
            .position(|v| *v == entry.id)
            .unwrap_or(usize::MAX)
    });
    Ok(ids)
}

pub(super) fn available<'a>(
    store: &crate::storage::Store,
    id: &'a str,
) -> Result<Model<'a>, String> {
    let model = find(id)?;
    if model.provider == OpenRouter && !router_choices(store)?.iter().any(|entry| entry.id == id) {
        return Err("coach_model".into());
    }
    Ok(model)
}

impl Model<'_> {
    pub(super) fn remote_id(&self) -> &str {
        self.id.split_once(':').map_or(self.id, |(_, name)| name)
    }

    fn rates(&self, prompt: u64) -> Option<(f64, f64, f64)> {
        match self.id {
            _ if self.provider == OpenRouter => None,
            _ if self.provider == OpenAi && self.id.starts_with("gpt-6") && prompt > 272_000 => {
                Some((2. * self.input, 2. * self.cached, 1.5 * self.output))
            }
            "anthropic:claude-haiku-5-5" if prompt > 100_000 => Some((0.5, 0.05, 2.5)),
            "gemini:gemini-3.1-pro-preview" if prompt > 200_000 => Some((4., 0.4, 18.)),
            "gemini:gemini-3.8-flash"
                if chrono::Utc::now().date_naive()
                    < chrono::NaiveDate::from_ymd_opt(2027, 1, 1)? =>
            {
                Some((0.75, 0.075, 3.75))
            }
            "qwen:qwen3.7-plus" if prompt > 256_000 => Some((1.2, 0.24, 4.8)),
            _ => Some((self.input, self.cached, self.output)),
        }
    }

    pub(super) fn view(&self) -> Value {
        let rates = self.rates(0);
        json!({"id":self.id,"label":self.label,"provider":self.provider.id(),
            "input":rates.map(|r|r.0),"cached":rates.map(|r|r.1),"output":rates.map(|r|r.2)})
    }

    pub(super) fn usage(&self, response: &Value) -> Option<Value> {
        use super::usage::Counts;
        // A provider can report an actual charge independently of the token
        // details, particularly on a stopped or incomplete generation.
        let billed = response["usage"]["cost"]
            .as_f64()
            .filter(|n| self.provider == OpenRouter && (0.0..=100_000.).contains(n));
        if let Some(counts) = Counts::read(self.provider, response) {
            return Some(counts.view(self.estimate(response, &counts), billed));
        }
        billed.map(|amount| {
            json!({"input":null,"output":null,"total":null,
            "cached":null,"written":null,"reasoning":null,"estimatedUsd":null,"billedUsd":amount})
        })
    }

    fn estimate(&self, response: &Value, c: &super::usage::Counts) -> Option<f64> {
        let (input, cached, output) = self.rates(c.input)?;
        let u = &response["usage"];
        let (hits, writes) = (c.cached.unwrap_or(0), c.written.unwrap_or(0));
        let ordinary = c.input.checked_sub(hits)?.checked_sub(writes)?;
        let short_long = |split: &Value, short: &str, long: &str| -> Option<(u64, u64)> {
            if split.is_null() {
                return Some((writes, 0));
            }
            let s = split[short].as_u64()?;
            let l = split[long].as_u64()?;
            (s.checked_add(l)? == writes).then_some((s, l))
        };
        let writes_cost = match self.provider {
            OpenAi => {
                if c.cached.is_none()
                    || response["service_tier"]
                        .as_str()
                        .is_some_and(|s| s != "default")
                {
                    return None;
                }
                if writes == 0 {
                    0.
                } else {
                    if self.id == "gpt-5.4-mini" {
                        return None;
                    }
                    let (s, l) = short_long(
                        &u["input_tokens_details"]["cache_write_tokens_details"],
                        "ttl_30m_tokens",
                        "ttl_12h_tokens",
                    )?;
                    s as f64 * 1.25 + l as f64 * 2.5
                }
            }
            Anthropic if writes > 0 => {
                let (s, l) = short_long(
                    &u["cache_creation"],
                    "ephemeral_5m_input_tokens",
                    "ephemeral_1h_input_tokens",
                )?;
                s as f64 * 1.25 + l as f64 * 2.
            }
            // No custom caching is requested. Kimi's default five-minute
            // writes cost the normal input rate.
            _ => writes as f64,
        };
        Some(
            ((ordinary as f64 + writes_cost) * input
                + hits as f64 * cached
                + c.output as f64 * output)
                / 1e6,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn costs_include_single_charges_for_cached_written_and_reasoning_tokens() {
        let mut response = json!({"service_tier":"default","usage":{
            "input_tokens":12000,"output_tokens":500,"total_tokens":12500,
            "input_tokens_details":{"cached_tokens":4000,"cache_write_tokens":7000,
                "cache_write_tokens_details":{"ttl_30m_tokens":3000,"ttl_12h_tokens":4000}},
            "output_tokens_details":{"reasoning_tokens":135}
        }});
        let terra = find("gpt-6.1-terra").unwrap();
        let astra = find("gpt-6.3-astra").unwrap();
        let cost = astra.usage(&response).unwrap()["estimatedUsd"]
            .as_f64()
            .unwrap();
        assert!((cost - 0.1396).abs() < 1e-10);
        let usage = terra.usage(&response).unwrap();
        assert_eq!(usage["total"], 12500);
        assert_eq!(usage["reasoning"], 135);
        assert!((usage["estimatedUsd"].as_f64().unwrap() - 0.01745).abs() < 1e-10);
        response["usage"]["input_tokens_details"] = json!({"cached_tokens":4000});
        for (model, expected) in MODELS
            .iter()
            .zip([0.00855, 0.00109, 0.0107, 0.0214, 0.0856])
        {
            let cost = model.usage(&response).unwrap()["estimatedUsd"]
                .as_f64()
                .unwrap();
            assert!((cost - expected).abs() < 1e-10, "{}: {}", model.id, cost);
        }
    }

    #[test]
    fn gpt_six_long_context_tier_includes_cached_input() {
        let astra = find("gpt-6.3-astra").unwrap();
        assert_eq!(astra.rates(272_000), Some((8., 0.4, 40.)));
        assert_eq!(astra.rates(272_001), Some((16., 0.8, 60.)));
        let model = find("gpt-6.1-terra").unwrap();
        assert_eq!(model.rates(272_000), Some((1., 0.05, 5.)));
        assert_eq!(model.rates(272_001), Some((2., 0.1, 7.5)));
        let response = json!({"usage":{"input_tokens":300000,"output_tokens":1000,
            "input_tokens_details":{"cached_tokens":50000,"cache_write_tokens":50000}}});
        assert!(
            (model.usage(&response).unwrap()["estimatedUsd"]
                .as_f64()
                .unwrap()
                - 0.5375)
                .abs()
                < 1e-10
        );
    }

    #[test]
    fn missing_usage_or_malformed_details_never_fabricate_an_estimate() {
        assert!(find("not-an-api-model").is_err());
        let model = &MODELS[1];
        assert!(model.usage(&json!({})).is_none());
        let mut r = json!({"usage":{"input_tokens":100,"output_tokens":10,"input_tokens_details":{"cached_tokens":120}}});
        assert!(model.usage(&r).unwrap()["estimatedUsd"].is_null());
        r["usage"]["input_tokens_details"] = json!({"cached_tokens":0,"cache_write_tokens":50,"cache_write_tokens_details":{"ttl_30m_tokens":3,"ttl_12h_tokens":4}});
        assert!(model.usage(&r).unwrap()["estimatedUsd"].is_null());
        r["usage"]["input_tokens_details"] = json!({"cached_tokens":0});
        r["service_tier"] = json!("priority");
        assert!(model.usage(&r).unwrap()["estimatedUsd"].is_null());
        r["usage"]["total_tokens"] = json!(999);
        assert!(model.usage(&r).is_none());
    }
}
