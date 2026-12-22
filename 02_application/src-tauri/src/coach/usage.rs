//! Normalize API counters without adding subsets (reasoning and cache hits) twice.
use super::model::Provider;
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Counts {
    pub input: u64,
    pub output: u64,
    pub cached: Option<u64>,
    pub written: Option<u64>,
    reasoning: Option<u64>,
}

impl Counts {
    pub(super) fn read(provider: Provider, response: &Value) -> Option<Self> {
        use Provider::*;
        let u = &response["usage"];
        let mut c = Self::default();
        let total = match provider {
            OpenAi => {
                c.input = u["input_tokens"].as_u64()?;
                c.output = u["output_tokens"].as_u64()?;
                c.cached = u["input_tokens_details"]["cached_tokens"].as_u64();
                c.written = u["input_tokens_details"]["cache_write_tokens"].as_u64();
                c.reasoning = u["output_tokens_details"]["reasoning_tokens"].as_u64();
                u["total_tokens"].as_u64()
            }
            Anthropic => {
                c.cached = u["cache_read_input_tokens"].as_u64();
                c.written = u["cache_creation_input_tokens"].as_u64();
                // Anthropic reports base input and cached tokens separately.
                c.input = u["input_tokens"]
                    .as_u64()?
                    .checked_add(c.cached.unwrap_or(0))?
                    .checked_add(c.written.unwrap_or(0))?;
                c.output = u["output_tokens"].as_u64()?;
                None
            }
            Gemini => {
                let u = &response["usageMetadata"];
                c.input = u["promptTokenCount"].as_u64()?;
                c.cached = u["cachedContentTokenCount"].as_u64();
                c.reasoning = u["thoughtsTokenCount"].as_u64();
                let total = u["totalTokenCount"].as_u64();
                c.output = match total {
                    Some(t) => t.checked_sub(c.input)?,
                    None => u["candidatesTokenCount"]
                        .as_u64()?
                        .checked_add(c.reasoning.unwrap_or(0))?,
                };
                total
            }
            OpenRouter | Kimi | Qwen => {
                c.input = u["prompt_tokens"].as_u64()?;
                c.output = u["completion_tokens"].as_u64()?;
                let d = &u["prompt_tokens_details"];
                c.cached = d["cached_tokens"]
                    .as_u64()
                    .or_else(|| u["cached_tokens"].as_u64());
                c.written = d["cache_write_tokens"].as_u64();
                c.reasoning = u["completion_tokens_details"]["reasoning_tokens"].as_u64();
                u["total_tokens"].as_u64()
            }
        };
        let sum = c.input.checked_add(c.output)?;
        if sum > 10_000_000 || total.is_some_and(|t| t != sum) {
            return None;
        }
        Some(c)
    }

    pub(super) fn view(&self, estimate: Option<f64>, billed: Option<f64>) -> Value {
        json!({"input":self.input,"output":self.output,"total":self.input+self.output,
            "cached":self.cached.filter(|v|*v<=self.input),
            "written":self.written.filter(|v|*v<=self.input),
            "reasoning":self.reasoning.filter(|v|*v<=self.output),
            "estimatedUsd":estimate,"billedUsd":billed})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coach::model::find;
    #[test]
    fn router_charge_does_not_depend_on_valid_token_details() {
        let model = find("openrouter:google/gemini-3.8-flash").unwrap();
        for amount in [0., 0.051] {
            let u = model.usage(&json!({"usage":{"cost":amount}})).unwrap();
            assert_eq!(u["billedUsd"], amount);
            assert!(u["input"].is_null() && u["total"].is_null());
        }
        assert!(model.usage(&json!({"usage":{"cost":-1}})).is_none());
        assert!(
            find("kimi:kimi-k3")
                .unwrap()
                .usage(&json!({"usage":{"cost":0.1}}))
                .is_none()
        );
    }

    #[test]
    fn disjoint_usage_formats_and_cost_sources() {
        let anthropic=find("anthropic:claude-sonnet-5-5").unwrap().usage(&json!({"usage":{
            "input_tokens":100,"cache_read_input_tokens":50,"cache_creation_input_tokens":20,"output_tokens":30}})).unwrap();
        assert_eq!(anthropic["input"], 170);
        assert_eq!(anthropic["total"], 200);
        assert_eq!(anthropic["estimatedUsd"], json!(0.000555));
        let gemini = find("gemini:gemini-3.5-flash-lite")
            .unwrap()
            .usage(&json!({"usageMetadata":{
            "promptTokenCount":400,"cachedContentTokenCount":120,"candidatesTokenCount":40,
            "thoughtsTokenCount":50,"totalTokenCount":490}}))
            .unwrap();
        assert_eq!(gemini["output"], 90);
        assert_eq!(gemini["total"], 490);
        let sample = json!({"usage":{"prompt_tokens":250,"completion_tokens":120,"total_tokens":370,
            "prompt_tokens_details":{"cached_tokens":120,"cache_write_tokens":80},
            "completion_tokens_details":{"reasoning_tokens":90},"cost":0.012345}});
        for id in [
            "kimi:kimi-k3",
            "qwen:qwen3.8-flash",
            "openrouter:moonshotai/kimi-k3",
        ] {
            let u = find(id).unwrap().usage(&sample).unwrap();
            assert_eq!(u["total"], 370);
            assert_eq!(u["reasoning"], 90);
            if id.starts_with("openrouter:") {
                assert_eq!(u["billedUsd"], 0.012345);
                assert!(u["estimatedUsd"].is_null());
            } else {
                assert!(u["billedUsd"].is_null());
                assert!(u["estimatedUsd"].is_number());
            }
        }
        let no_price = json!({"usage":{"prompt_tokens":4,"completion_tokens":5}});
        let u = find("openrouter:google/gemini-3.8-flash")
            .unwrap()
            .usage(&no_price)
            .unwrap();
        assert!(u["billedUsd"].is_null() && u["estimatedUsd"].is_null());
    }
}
