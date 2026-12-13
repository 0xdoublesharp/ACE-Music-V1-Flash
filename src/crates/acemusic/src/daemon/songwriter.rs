//! Reuse local chat servers or send one explicit request to a selected hosted API.
//! Endpoints are fixed. No redirects, credentials on disk, or provider fallback.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::time::Duration;

const LM_STUDIO: &str = "http://127.0.0.1:1234";
const OLLAMA: &str = "http://127.0.0.1:11434";
const INSTRUCTIONS: &str = "Write an original song for a local music generator. Return only JSON with two string fields: style and lyrics. Style is a concise English production description, led by the requested genre, with a specific tempo in BPM, groove, instruments, vocal delivery and mix. Do not let the subject change the genre. For hip-hop, specify a rapped vocal, drum pattern and bass. Lyrics should be singable in the requested language or the user's language, with short lines, specific imagery, the requested rhyme scheme and a memorable repeated hook. Use section labels like [Verse] and [Chorus] on separate lines. Default to two eight-line verses and a repeated four-line chorus. No markdown, explanations, URLs or artist imitations.";

fn agent(seconds: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(seconds)))
        .build()
        .into()
}

fn choices(provider: &str, catalog: &Value) -> Vec<Value> {
    catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|item| {
            let key = match provider {
                "LM Studio" if item["type"] == "llm" => item["key"].as_str().unwrap_or_default(),
                "Ollama" if item["remote_host"].is_null() && item["remote_model"].is_null() => {
                    item["name"].as_str().unwrap_or_default()
                }
                _ => return vec![],
            };
            let lower = key.to_ascii_lowercase();
            if key.is_empty() || lower.contains("cloud") || lower.contains("embed") {
                return vec![];
            }
            if provider == "LM Studio" {
                // Use the actual loaded instance. Requesting the catalog key can silently
                // load a different, much larger quantization alongside the music models.
                let loaded: Vec<_> = item["loaded_instances"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|instance| instance["id"].as_str())
                    .map(|id| json!({"id":id,"available":true}))
                    .collect();
                if !loaded.is_empty() {
                    return loaded;
                }
            }
            vec![json!({"id":key,"available":provider=="Ollama"})]
        })
        .collect()
}

fn scan(provider: &str) -> Result<Vec<Value>> {
    let endpoint = match provider {
        "LM Studio" => format!("{LM_STUDIO}/api/v1/models"),
        "Ollama" => format!("{OLLAMA}/api/tags"),
        _ => anyhow::bail!("Unknown local provider"),
    };
    let catalog: Value = agent(3).get(endpoint).call()?.body_mut().read_json()?;
    Ok(choices(provider, &catalog))
}

pub(super) fn models() -> Value {
    json!({"LM Studio":scan("LM Studio").ok(), "Ollama":scan("Ollama").ok()})
}

fn parse(text: &str) -> Result<Value> {
    let text = text.rsplit("</think>").next().unwrap_or_default().trim();
    let result: Value =
        serde_json::from_str(text.trim_start_matches("```json").trim_matches('`').trim())
            .context("The model did not return a song. Try again or choose another model.")?;
    let field = |key: &str| {
        result[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("Incomplete song. Try again or choose another model.")
    };
    Ok(json!({"style":field("style")?, "lyrics":field("lyrics")?}))
}

fn prompt(data: &Value) -> Result<String> {
    let idea = data["idea"].as_str().unwrap_or_default().trim();
    let theme = data["theme"].as_str().unwrap_or_default().trim();
    ensure!(
        !idea.is_empty() && idea.chars().count() <= 2000 && theme.chars().count() <= 300,
        "Enter an idea up to 2000 characters and a theme up to 300 characters"
    );
    let rhyme = match data["rhyme"].as_str().unwrap_or("auto") {
        "auto" => "Choose a rhyme pattern that fits the genre. Use internal rhymes for rap.",
        "aabb" => "Use AABB end rhymes in each four-line group.",
        "abab" => "Use ABAB alternating end rhymes in each four-line group.",
        "internal" => {
            "Use multisyllabic internal rhymes and linked end rhymes with a consistent cadence."
        }
        "free" => "Use free verse without forcing rhymes.",
        _ => anyhow::bail!("Unknown rhyme scheme"),
    };
    let motif = if theme.is_empty() {
        String::new()
    } else {
        format!(
            "\nRecurring theme: {theme}. Build the hook around it and develop it in every verse."
        )
    };
    Ok(format!(
        "{idea}{motif}\n{rhyme} Keep stresses aligned with the beat. Review the rhyme sounds and line lengths before returning only the song. Never print rhyme letters."
    ))
}

fn hosted_body(provider: &str, model: &str, input: &str, schema: &Value) -> Result<Value> {
    ensure!(
        !model.is_empty()
            && model.len() <= 120
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)),
        "Invalid model ID"
    );
    match provider {
        "OpenAI" => Ok(
            json!({"model":model,"instructions":INSTRUCTIONS,"input":input,
            "store":false,"max_output_tokens":3000,
            "text":{"format":{"type":"json_schema","name":"song","strict":true,"schema":schema}}}),
        ),
        "Claude" => Ok(
            json!({"model":model,"system":INSTRUCTIONS,"max_tokens":3000,
            "messages":[{"role":"user","content":input}],
            "output_config":{"format":{"type":"json_schema","schema":schema}}}),
        ),
        _ => anyhow::bail!("Unknown songwriting provider"),
    }
}

fn hosted_result(provider: &str, result: &Value) -> Result<Value> {
    let text = if provider == "OpenAI" {
        result["output"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["type"] == "message")
            .flat_map(|item| item["content"].as_array().into_iter().flatten())
            .find(|part| part["type"] == "output_text")
    } else {
        result["content"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|part| part["type"] == "text")
    };
    parse(
        text.and_then(|part| part["text"].as_str())
            .context("No song returned. Try a different idea.")?,
    )
}

fn hosted(provider: &str, model: &str, input: &str, schema: &Value, data: &Value) -> Result<Value> {
    ensure!(
        data["send_to"] == provider,
        "Confirm the selected hosted provider"
    );
    let key = data["api_key"].as_str().unwrap_or_default().trim();
    ensure!(
        !key.is_empty() && key.len() <= 2048 && key.bytes().all(|b| b.is_ascii_graphic()),
        "Enter a valid provider API key"
    );
    let body = hosted_body(provider, model, input, schema)?;
    let client = agent(180);
    let request = match provider {
        "OpenAI" => client
            .post("https://api.openai.com/v1/responses")
            .header("Authorization", format!("Bearer {key}")),
        "Claude" => client
            .post("https://api.anthropic.com/v1/messages")
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
        _ => anyhow::bail!("Unknown songwriting provider"),
    };
    let mut response = request.send_json(&body).map_err(|error| match error {
        ureq::Error::StatusCode(401 | 403) => {
            anyhow::anyhow!("{provider} rejected the API key or model access.")
        }
        ureq::Error::StatusCode(429) => anyhow::anyhow!("{provider} rate or usage limit reached."),
        _ => anyhow::anyhow!("{provider} request failed. Check the model ID and connection."),
    })?;
    let result: Value = response.body_mut().read_json()?;
    hosted_result(provider, &result)
}

pub(super) fn draft(data: &Value) -> Result<Value> {
    let provider = data["provider"].as_str().context("Select a provider")?;
    let model = data["model"].as_str().context("Select a model")?;
    let idea = prompt(data)?;
    let schema = json!({"type":"object","properties":{"style":{"type":"string"},"lyrics":{"type":"string"}},"required":["style","lyrics"],"additionalProperties":false});
    if matches!(provider, "OpenAI" | "Claude") {
        return hosted(provider, model, &idea, &schema, data);
    }
    ensure!(
        scan(provider)?
            .iter()
            .any(|entry| entry["id"] == model && entry["available"] == true),
        "Refresh the local model list and select an installed model"
    );
    let messages = json!([{"role":"system","content":INSTRUCTIONS},{"role":"user","content":idea}]);
    let (url, body) = if provider == "LM Studio" {
        (
            format!("{LM_STUDIO}/v1/chat/completions"),
            json!({
                "model":model,"messages":messages,"max_tokens":1800,"temperature":0.8,"stream":false,
                "response_format":{"type":"json_schema","json_schema":{"name":"song","strict":true,"schema":schema}}
            }),
        )
    } else {
        (
            format!("{OLLAMA}/api/chat"),
            json!({"model":model,"messages":messages,"think":false,
            "stream":false,"format":schema,"options":{"num_predict":1800,"temperature":0.8}}),
        )
    };
    let result: Value = agent(180)
        .post(url)
        .send_json(body)
        .with_context(|| {
            format!("{provider} could not draft with {model}. Check the local server and model.")
        })?
        .body_mut()
        .read_json()?;
    let message = if provider == "LM Studio" {
        &result["choices"][0]["message"]
    } else {
        &result["message"]
    };
    parse(message["content"].as_str().context("No song returned")?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_local_text_models_are_selectable() {
        let catalog = json!({"models":[{"type":"llm","key":"qwen"},{"type":"embedding","key":"vector"},
            {"name":"local:4b"},{"name":"remote","remote_host":"example.org"},{"name":"foo:cloud"},{"name":"embed"}]});
        assert_eq!(
            choices("LM Studio", &catalog),
            [json!({"id":"qwen","available":false})]
        );
        let loaded =
            json!({"models":[{"type":"llm","key":"qwen","loaded_instances":[{"id":"small"}]}]});
        assert_eq!(
            choices("LM Studio", &loaded),
            [json!({"id":"small","available":true})]
        );
        assert_eq!(
            choices("Ollama", &catalog),
            [json!({"id":"local:4b","available":true})]
        );
        assert!(
            draft(&json!({"provider":"http://example.org","model":"bad","idea":"song"})).is_err()
        );
    }
    #[test]
    fn both_fields_are_required_and_reasoning_is_not_displayed() {
        assert_eq!(
            parse(r#"<think>plan</think>{"style":" rap ","lyrics":"[Verse]\nBeat"}"#).unwrap(),
            json!({"style":"rap","lyrics":"[Verse]\nBeat"})
        );
        assert!(parse(r#"{"lyrics":"x","style":"  "}"#).is_err());
        assert!(parse("not a song").is_err());
    }

    #[test]
    fn hosted_requests_are_explicit_and_include_the_theme_and_rhyme() {
        let data = json!({"provider":"OpenAI","model":"gpt-4.1-mini","idea":"rap","theme":"home","rhyme":"abab"});
        assert!(draft(&data).unwrap_err().to_string().contains("Confirm"));
        let input = prompt(&data).unwrap();
        assert!(input.contains("home") && input.contains("ABAB"));
        for provider in ["OpenAI", "Claude"] {
            let body = hosted_body(provider, "test", &input, &json!({})).unwrap();
            assert!(body.to_string().contains("ABAB"));
            assert!(body.get("api_key").is_none());
        }
        let text = r#"{"style":"rap","lyrics":"[Verse]"}"#;
        let openai = json!({"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":text}]}]});
        let claude = json!({"content":[{"type":"text","text":text}]});
        assert_eq!(
            hosted_result("OpenAI", &openai).unwrap(),
            hosted_result("Claude", &claude).unwrap()
        );
        assert!(hosted_result("OpenAI", &json!({"output":[]})).is_err());
        assert!(hosted_body("custom", "test", &input, &json!({})).is_err());
    }
}
