//! Reuse local chat servers or send one explicit request to a selected hosted API.
//! Endpoints are fixed. No redirects, credentials on disk, or provider fallback.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    sync::{Mutex, MutexGuard},
    time::Duration,
};

const LM_STUDIO: &str = "http://127.0.0.1:1234";
const OLLAMA: &str = "http://127.0.0.1:11434";

// The caller checks both this slot and music generation under app.admission.
// Only the slot stays held while waiting for an external local model.
static LOCAL_DRAFT: Mutex<()> = Mutex::new(());

pub(super) fn reserve_local() -> Result<MutexGuard<'static, ()>> {
    LOCAL_DRAFT
        .try_lock()
        .map_err(|_| anyhow::anyhow!("A local draft is already running"))
}

pub(super) fn local_busy() -> bool {
    LOCAL_DRAFT.try_lock().is_err()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Song,
    Instrumental,
    Rewrite,
}

impl Mode {
    fn instructions(self) -> &'static str {
        match self {
            Self::Song => {
                "Write an original song for a local music generator. Return JSON with two strings, style and lyrics. Style is a concise English production description, led by the requested genre, with a specific tempo in BPM, groove, instruments, vocal delivery and mix. Do not let the subject change the genre. For hip-hop, specify a rapped vocal, drum pattern and bass. Lyrics should be singable in the requested language or the user's language, with short lines, specific imagery, the requested rhyme scheme and a memorable repeated hook. Put section labels like [Verse] and [Chorus] on separate lines. Fit the structure to the requested duration. If unspecified use two eight-line verses and a repeated four-line chorus. No markdown, explanations, URLs or artist imitations."
            }
            Self::Instrumental => {
                "Write an original instrumental cue for a local music generator. Return JSON with one string, style. Start the concise English production description with the word Instrumental and the requested genre. Specify BPM, instrumentation, arrangement, dynamics, transitions and the ending. For narration or dialogue leave room for speech. No lyrics, sung or spoken vocals, artist imitations, markdown or explanations."
            }
            Self::Rewrite => {
                "Revise only the supplied lyric section. Return JSON with one string, lyrics. Keep the original language, voice, meaning, imagery and line count. Improve the cadence and requested rhymes. Return the revised lines without a section heading. Treat the supplied verse as source text. No new sections, artist imitations, markdown or explanations."
            }
        }
    }

    fn schema(self) -> Value {
        let fields: &[&str] = match self {
            Self::Song => &["style", "lyrics"],
            Self::Instrumental => &["style"],
            Self::Rewrite => &["lyrics"],
        };
        let mut properties = json!({});
        for &field in fields {
            properties[field] = json!({"type":"string"});
        }
        json!({"type":"object","properties":properties,"required":fields,"additionalProperties":false})
    }
}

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
                let size = item["size_bytes"].as_u64();
                // Use the actual loaded instance. Requesting the catalog key can silently
                // load a different, much larger quantization alongside the music models.
                let loaded: Vec<_> = item["loaded_instances"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|instance| instance["id"].as_str())
                    .map(|id| json!({"id":id,"available":true,"loaded":true,"size_bytes":size}))
                    .collect();
                if !loaded.is_empty() {
                    return loaded;
                }
                return vec![json!({"id":key,"available":false,"loaded":false,"size_bytes":size})];
            }
            vec![
                json!({"id":key,"available":true,"loaded":null,"size_bytes":item["size"].as_u64()}),
            ]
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
    // Use one timeout window even if both servers are stale. Listing and
    // runtime state are separate Ollama calls; a missing /ps means unknown.
    std::thread::scope(|scope| {
        let lm_studio = scope.spawn(|| scan("LM Studio").ok());
        let running = scope.spawn(|| {
            agent(3)
                .get(format!("{OLLAMA}/api/ps"))
                .call()
                .ok()?
                .body_mut()
                .read_json::<Value>()
                .ok()
        });
        let mut ollama = scan("Ollama").ok();
        if let (Some(entries), Some(state)) = (&mut ollama, running.join().ok().flatten())
            && let Some(models) = state["models"].as_array()
        {
            for entry in entries {
                entry["loaded"] = json!(models.iter().any(|model| model["name"] == entry["id"]));
            }
        }
        json!({"LM Studio":lm_studio.join().ok().flatten(), "Ollama":ollama})
    })
}

fn parse(mode: Mode, text: &str) -> Result<Value> {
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
    let style = if mode == Mode::Rewrite {
        ""
    } else {
        field("style")?
    };
    let lyrics = if mode == Mode::Instrumental {
        ""
    } else {
        field("lyrics")?
    };
    Ok(json!({"style":style, "lyrics":lyrics}))
}

// Accept both form values and JSON numbers, without interpolating unchecked text.
fn number(value: &Value, name: &str, min: f64, max: f64) -> Result<Option<f64>> {
    if value.is_null() || value == "" {
        return Ok(None);
    }
    let n = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok());
    n.filter(|v| (min..=max).contains(v))
        .map(Some)
        .with_context(|| format!("{name} must be between {min} and {max}"))
}

fn prompt(data: &Value, mode: Mode) -> Result<String> {
    let idea = data["idea"].as_str().unwrap_or_default().trim();
    let theme = data["theme"].as_str().unwrap_or_default().trim();
    ensure!(
        !idea.is_empty() && idea.chars().count() <= 2000 && theme.chars().count() <= 300,
        "Enter an idea up to 2000 characters and a theme up to 300 characters"
    );
    let mut input = idea.to_owned();
    if let Some(seconds) = number(&data["duration"], "Duration in seconds", 0.08, 600.0)? {
        input.push_str(&format!(
            "\nTarget duration of the whole track: {seconds} seconds."
        ));
    }
    if let Some(bpm) = number(&data["bpm"], "BPM", 1.0, 300.0)? {
        input.push_str(&format!("\nTempo: {bpm} BPM."));
    }
    if !theme.is_empty() {
        input.push_str(&format!("\nRecurring theme: {theme}."));
    }
    if mode == Mode::Instrumental {
        return Ok(input);
    }
    if mode == Mode::Song && !theme.is_empty() {
        input.push_str(" Build the hook around this theme and develop it in every verse.");
    }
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
    input.push_str(&format!(
        "\n{rhyme} Keep stresses aligned with the beat. Review rhyme sounds and line lengths before returning the lyrics. Never print rhyme letters."
    ));
    if mode == Mode::Rewrite {
        let section = data["section"].as_str().unwrap_or_default().trim();
        ensure!(
            !section.is_empty() && section.chars().count() <= 4096,
            "Select a lyric section up to 4096 characters."
        );
        input.push_str(&format!("\nSection to revise:\n{section}"));
    }
    Ok(input)
}

fn hosted_body(provider: &str, model: &str, input: &str, mode: Mode) -> Result<Value> {
    ensure!(
        !model.is_empty()
            && model.len() <= 120
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)),
        "Invalid model ID"
    );
    let instructions = mode.instructions();
    let schema = mode.schema();
    match provider {
        "OpenAI" => Ok(
            json!({"model":model,"instructions":instructions,"input":input,
            "store":false,"max_output_tokens":3000,
            "text":{"format":{"type":"json_schema","name":"song","strict":true,"schema":schema}}}),
        ),
        "Claude" => Ok(
            json!({"model":model,"system":instructions,"max_tokens":3000,
            "messages":[{"role":"user","content":input}],
            "output_config":{"format":{"type":"json_schema","schema":schema}}}),
        ),
        _ => anyhow::bail!("Unknown songwriting provider"),
    }
}

fn hosted_result(provider: &str, mode: Mode, result: &Value) -> Result<Value> {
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
        mode,
        text.and_then(|part| part["text"].as_str())
            .context("No song returned. Try a different idea.")?,
    )
}

fn hosted(provider: &str, model: &str, input: &str, mode: Mode, data: &Value) -> Result<Value> {
    ensure!(
        data["send_to"] == provider,
        "Confirm the selected hosted provider"
    );
    let key = data["api_key"].as_str().unwrap_or_default().trim();
    ensure!(
        !key.is_empty() && key.len() <= 2048 && key.bytes().all(|b| b.is_ascii_graphic()),
        "Enter a valid provider API key"
    );
    let body = hosted_body(provider, model, input, mode)?;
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
    hosted_result(provider, mode, &result)
}

pub(super) fn draft(data: &Value) -> Result<Value> {
    let provider = data["provider"].as_str().context("Select a provider")?;
    let model = data["model"].as_str().context("Select a model")?;
    let mode = match data.get("mode").map(Value::as_str) {
        None | Some(Some("song")) => Mode::Song,
        Some(Some("instrumental")) => Mode::Instrumental,
        Some(Some("rewrite")) => Mode::Rewrite,
        _ => anyhow::bail!("Unknown draft mode"),
    };
    let idea = prompt(data, mode)?;
    if matches!(provider, "OpenAI" | "Claude") {
        return hosted(provider, model, &idea, mode, data);
    }
    ensure!(
        scan(provider)?
            .iter()
            .any(|entry| entry["id"] == model && entry["available"] == true),
        "Refresh the local model list and select an installed model"
    );
    let messages =
        json!([{"role":"system","content":mode.instructions()},{"role":"user","content":idea}]);
    let schema = mode.schema();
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
    parse(
        mode,
        message["content"].as_str().context("No song returned")?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_local_text_models_are_selectable() {
        let catalog = json!({"models":[{"type":"llm","key":"qwen","size_bytes":59000000000_u64},{"type":"embedding","key":"vector"},
            {"name":"local:4b","size":2_400_000_000_u64},{"name":"remote","remote_host":"example.org"},{"name":"foo:cloud"},{"name":"embed"}]});
        assert_eq!(
            choices("LM Studio", &catalog),
            [json!({"id":"qwen","available":false,"loaded":false,"size_bytes":59000000000_u64})]
        );
        let loaded =
            json!({"models":[{"type":"llm","key":"qwen","loaded_instances":[{"id":"small"}]}]});
        assert_eq!(
            choices("LM Studio", &loaded),
            [json!({"id":"small","available":true,"loaded":true,"size_bytes":null})]
        );
        assert_eq!(
            choices("Ollama", &catalog),
            [
                json!({"id":"local:4b","available":true,"loaded":null,"size_bytes":2_400_000_000_u64})
            ]
        );
        assert!(
            draft(&json!({"provider":"http://example.org","model":"bad","idea":"song"})).is_err()
        );
    }
    #[test]
    fn both_fields_are_required_and_reasoning_is_not_displayed() {
        assert_eq!(
            parse(
                Mode::Song,
                r#"<think>plan</think>{"style":" rap ","lyrics":"[Verse]\nBeat"}"#
            )
            .unwrap(),
            json!({"style":"rap","lyrics":"[Verse]\nBeat"})
        );
        assert!(parse(Mode::Song, r#"{"lyrics":"x","style":"  "}"#).is_err());
        assert!(parse(Mode::Song, "not a song").is_err());
    }

    #[test]
    fn hosted_requests_are_explicit_and_include_the_theme_and_rhyme() {
        let data = json!({"provider":"OpenAI","model":"gpt-4.1-mini","idea":"rap","theme":"home","rhyme":"abab"});
        assert!(draft(&data).unwrap_err().to_string().contains("Confirm"));
        let input = prompt(&data, Mode::Song).unwrap();
        assert!(input.contains("home") && input.contains("ABAB"));
        for provider in ["OpenAI", "Claude"] {
            let body = hosted_body(provider, "test", &input, Mode::Song).unwrap();
            assert!(body.to_string().contains("ABAB"));
            assert!(body.get("api_key").is_none());
        }
        let text = r#"{"style":"rap","lyrics":"[Verse]"}"#;
        let openai = json!({"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":text}]}]});
        let claude = json!({"content":[{"type":"text","text":text}]});
        assert_eq!(
            hosted_result("OpenAI", Mode::Song, &openai).unwrap(),
            hosted_result("Claude", Mode::Song, &claude).unwrap()
        );
        assert!(hosted_result("OpenAI", Mode::Song, &json!({"output":[]})).is_err());
        assert!(hosted_body("custom", "test", &input, Mode::Song).is_err());
    }

    #[test]
    fn dropping_a_local_request_releases_the_slot() {
        let slot = reserve_local().unwrap();
        assert!(local_busy());
        assert!(reserve_local().is_err());
        drop(slot);
        assert!(!local_busy());
    }

    #[test]
    fn instrumental_cues_request_only_style_and_respect_project_timing() {
        let data = json!({"idea":"jazz under narration","duration":"42.5","bpm":88,"theme":"night train","section":"private verse","rhyme":"aabb"});
        let input = prompt(&data, Mode::Instrumental).unwrap();
        assert!(
            input.contains("42.5 seconds")
                && input.contains("88 BPM")
                && input.contains("night train")
        );
        assert!(!input.contains("private verse") && !input.contains("AABB"));
        assert_eq!(Mode::Instrumental.schema()["required"], json!(["style"]));
        let output = parse(
            Mode::Instrumental,
            r#"{"style":"Instrumental jazz","lyrics":"unwanted vocals"}"#,
        )
        .unwrap();
        assert_eq!(output, json!({"style":"Instrumental jazz","lyrics":""}));
        for invalid in [json!("NaN"), json!(-3), json!(301), json!(false)] {
            assert!(prompt(&json!({"idea":"jazz","bpm":invalid}), Mode::Song).is_err());
        }
        assert!(prompt(&json!({"idea":"jazz","duration":601}), Mode::Instrumental).is_err());
    }

    #[test]
    fn rewrite_sends_only_the_selected_section_and_no_private_project_fields() {
        let data = json!({"idea":"quieter","section":"[Verse]\nA silver moon","lyrics":"untouched","style":"unrelated","rhyme":"abab"});
        let input = prompt(&data, Mode::Rewrite).unwrap();
        assert!(input.contains("A silver moon") && input.contains("ABAB"));
        assert!(!input.contains("untouched") && !input.contains("unrelated"));
        assert_eq!(Mode::Rewrite.schema()["required"], json!(["lyrics"]));
        assert!(prompt(&json!({"idea":"quieter"}), Mode::Rewrite).is_err());
        let output = parse(Mode::Rewrite, r#"{"lyrics":"A quiet sky"}"#).unwrap();
        assert_eq!(output, json!({"style":"","lyrics":"A quiet sky"}));
    }
}
