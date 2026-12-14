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
        .map_err(|_| anyhow::anyhow!("A local draft or transcription is already running"))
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
                "Write an original song for a local music generator. Return JSON including style and lyrics. Style is a concise English production description, led by the requested genre, with a specific tempo in BPM, groove, instruments, vocal delivery and mix. Do not let the subject change the genre. For hip-hop, specify a rapped vocal, drum pattern and bass. Lyrics should be singable in the requested language or the user's language, with short lines, specific imagery, the requested rhyme scheme and a memorable repeated hook. Put section labels like [Verse] and [Chorus] on separate lines. Fit the structure to the requested duration, reserving the last few bars for an instrumental outro. Finish the words before the fade, put [Outro] alone on the final line and describe the groove fading to silence in the style. If unspecified use two eight-line verses and a repeated four-line chorus. No markdown, explanations, URLs or artist imitations."
            }
            Self::Instrumental => {
                "Write an original instrumental cue for a local music generator. Return JSON including style. Start the concise English production description with the word Instrumental and the requested genre. Specify BPM, instrumentation, arrangement, dynamics, transitions and a short outro that resolves the main motif and fades to silence within the cue duration. For narration or dialogue leave room for speech. No lyrics, sung or spoken vocals, artist imitations, markdown or explanations."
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

    fn local_schema(self) -> Value {
        let mut schema = self.schema();
        if self != Self::Rewrite {
            for (key, kind) in [
                ("bpm", json!({"type":"integer","minimum":1,"maximum":300})),
                (
                    "duration",
                    json!({"type":"number","minimum":0.08,"maximum":600}),
                ),
                ("keyscale", json!({"type":"string"})),
                ("timesignature", json!({"type":"string","enum":METERS})),
            ] {
                schema["properties"][key] = kind;
                schema["required"].as_array_mut().unwrap().push(json!(key));
            }
        }
        schema
    }
}

const METERS: [&str; 4] = ["2/4", "3/4", "4/4", "6/8"];

// Match the music engine's estimate of reclaimable memory on macOS. This is
// sampled again right before loading, independently of the UI's last refresh.
pub(super) fn available_memory() -> Option<u64> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let output = std::process::Command::new("/usr/bin/vm_stat")
        .output()
        .ok()?;
    memory_report(std::str::from_utf8(&output.stdout).ok()?)
}

fn memory_report(report: &str) -> Option<u64> {
    let size: u64 = report
        .lines()
        .next()?
        .split("page size of ")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let mut pages = 0u64;
    for label in ["Pages free:", "Pages inactive:", "Pages speculative:"] {
        let value = report.lines().find_map(|line| line.strip_prefix(label))?;
        pages = pages.checked_add(value.trim().trim_end_matches('.').parse().ok()?)?;
    }
    pages.checked_mul(size).filter(|_| size > 0)
}

fn budget(entry: &mut Value, free: Option<u64>) {
    if entry["loaded"] == true {
        entry["available"] = json!(true);
        entry["loadable"] = json!(false);
        return;
    }
    let (Some(size), Some(free)) = (entry["size_bytes"].as_u64().filter(|&n| n > 0), free) else {
        return;
    };
    if entry["key"].is_string() {
        // A file-size multiplier is not a reliable estimate for an MLX model.
        // LM Studio checks the requested context and its own loading guardrails.
        entry["available"] = json!(true);
        entry["loadable"] = json!(true);
        return;
    }
    let needed = size.saturating_add((size / 5).max(2 << 30));
    entry["required_bytes"] = json!(needed);
    entry["free_bytes"] = json!(free);
    entry["available"] = json!(needed <= free);
    entry["loadable"] = json!(false);
}

fn eligible(entry: &Value, data: &Value) -> bool {
    entry["id"] == data["model"]
        && entry["available"] == true
        && (entry["loadable"] != true || data["load"] == true)
        && (entry["variant"].is_null() || entry["variant"] == data["variant"])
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
                let studio_entry=|mut entry:Value| {
                    if item["capabilities"]["reasoning"]["allowed_options"].as_array()
                        .is_some_and(|options| options.iter().any(|value|value=="off")) {
                        entry["reasoning_off"]=json!(true);
                    }
                    entry
                };
                // Use the actual loaded instance. Requesting the catalog key can silently
                // load a different, much larger quantization alongside the music models.
                let loaded: Vec<_> = item["loaded_instances"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|instance| instance["id"].as_str())
                    .map(|id| studio_entry(json!({"id":id,"key":key,"available":true,"loaded":true,"size_bytes":size})))
                    .collect();
                if !loaded.is_empty() {
                    return loaded;
                }
                let mut entry=json!({"id":key,"key":key,"variant":item["selected_variant"],
                    "bits":item["quantization"]["bits_per_weight"],"available":false,"loaded":false,"size_bytes":size});
                // The Studio catalog only gives the size of the selected variant.
                // Other variants need to be loaded in Studio before we can address them.
                if let Some(variants)=item["variants"].as_array() {
                    entry["alternatives"]=json!(variants.iter().filter(|v|v.is_string() && **v!=item["selected_variant"]).collect::<Vec<_>>());
                }
                return vec![studio_entry(entry)];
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

fn running_ollama() -> Option<Value> {
    agent(3)
        .get(format!("{OLLAMA}/api/ps"))
        .call()
        .ok()?
        .body_mut()
        .read_json()
        .ok()
}

fn inspect(entries: &mut [Value], state: Option<Value>, free: Option<u64>) {
    let running = state.as_ref().and_then(|s| s["models"].as_array());
    for entry in entries {
        if let Some(models) = running {
            entry["loaded"] = json!(models.iter().any(|model| model["name"] == entry["id"]));
        }
        budget(entry, free);
    }
}

pub(super) fn models(provider: Option<&str>) -> Result<Value> {
    // The composer queries only the selected server. Keep the combined inventory
    // for tools that explicitly list all installed writers.
    ensure!(
        matches!(provider, None | Some("LM Studio" | "Ollama")),
        "Unknown local provider"
    );
    // Use one timeout window even if both servers are stale. Listing and
    // runtime state are separate Ollama calls; a missing /ps means unknown.
    Ok(std::thread::scope(|scope| {
        let studio = (provider != Some("Ollama")).then(|| scope.spawn(|| scan("LM Studio").ok()));
        let running = (provider != Some("LM Studio")).then(|| scope.spawn(running_ollama));
        let mut catalog = json!({});
        let free = available_memory();
        if let Some(task) = running {
            let mut ollama = scan("Ollama").ok();
            if let Some(entries) = &mut ollama {
                inspect(entries, task.join().ok().flatten(), free);
            }
            catalog["Ollama"] = json!(ollama);
        }
        if let Some(task) = studio {
            let mut models = task.join().ok().flatten();
            if let Some(entries) = &mut models {
                inspect(entries, None, free);
            }
            catalog["LM Studio"] = json!(models);
        }
        catalog
    }))
}

// Some writers annotate each rhyme with a letter. A repeated label on lyric
// lines is a scheme. Leave section headings, isolated letters and ad-libs alone.
fn performance_text(lyrics: &str) -> String {
    fn marker(line: &str) -> Option<(&str, u8)> {
        let (words, label) = line.trim_end().rsplit_once(' ')?;
        match label.as_bytes() {
            [b'(', letter @ b'A'..=b'Z', b')'] | [b'[', letter @ b'A'..=b'Z', b']']
                if !words.trim().is_empty() =>
            {
                Some((words.trim_end(), *letter))
            }
            _ => None,
        }
    }
    let mut seen = [0_u16; 26];
    for (_, letter) in lyrics.lines().filter_map(marker) {
        let count = &mut seen[usize::from(letter - b'A')];
        *count = count.saturating_add(1);
    }
    if !seen.iter().any(|&count| count > 1) {
        return lyrics.to_owned();
    }
    lyrics
        .lines()
        .map(|line| {
            marker(line)
                .filter(|(_, letter)| seen[usize::from(*letter - b'A')] > 1)
                .map_or(line, |(words, _)| words)
        })
        .collect::<Vec<_>>()
        .join("\n")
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
    let mut song = json!({"style":style, "lyrics":performance_text(lyrics)});
    if mode != Mode::Rewrite {
        if let Some(bpm) = result["bpm"].as_u64().filter(|b| (1..=300).contains(b)) {
            song["bpm"] = json!(bpm);
        }
        if let Some(duration) = result["duration"]
            .as_f64()
            .filter(|s| (0.08..=600.0).contains(s))
        {
            let rounded = (duration * 100.).round() / 100.;
            song["duration"] = if rounded.fract() == 0. {
                json!(rounded as u64)
            } else {
                json!(rounded)
            };
        }
        if result["timesignature"]
            .as_str()
            .is_some_and(|meter| METERS.contains(&meter))
        {
            song["timesignature"] = result["timesignature"].clone();
        }
        if let Some((pitch, scale)) = result["keyscale"]
            .as_str()
            .and_then(|s| s.trim().split_once(' '))
            && matches!(scale, "major" | "minor")
            && matches!(pitch.as_bytes(), [b'A'..=b'G'] | [b'A'..=b'G', b'#' | b'b'])
        {
            song["keyscale"] = json!(format!("{pitch} {scale}"));
        }
    }
    Ok(song)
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
        "aabb" => {
            "Write in rhyming couplets. Rhyme lines 1 and 2, then switch sounds for lines 3 and 4 of each group. Use distinct words with the same stressed vowel and ending."
        }
        "abab" => {
            "Use alternating rhymes. Rhyme lines 1 and 3, then lines 2 and 4 of each group. Use distinct words with the same stressed vowel and ending."
        }
        "internal" => {
            "Use multisyllabic internal rhymes and linked end rhymes with a consistent cadence."
        }
        "free" => "Use free verse without forcing rhymes.",
        _ => anyhow::bail!("Unknown rhyme scheme"),
    };
    input.push_str(&format!(
        "\n{rhyme} Plan the end words first. Check each pair by sound and keep the stresses on the beat. Output only the words to perform and section headings. Omit annotations and line numbers."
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

fn local_prompt(data: &Value, mode: Mode) -> Result<String> {
    let mut input = prompt(data, mode)?;
    if mode == Mode::Song {
        input.push_str("\nFollow the requested section lengths. Give each verse a concrete scene and build to a short, repeatable hook. For rap, specify the rap delivery in the style, write one line per bar and add internal rhymes without losing the end rhymes.");
    }
    if mode != Mode::Rewrite {
        input.push_str("\nAlso return bpm (integer), duration (total seconds), keyscale (like F# minor or Eb major) and timesignature (usually 4/4). Match the production description and the intended length. Honor explicit settings. Estimate duration from bars and tempo when no length is given.");
        if let Some(max) = number(&data["max_duration"], "Maximum duration", 0.08, 600.)? {
            input.push_str(&format!("\nLimit the full arrangement to {max} seconds."));
        }
        for (name, label) in [("keyscale", "Key"), ("timesignature", "Meter")] {
            if let Some(value) = data[name].as_str() {
                ensure!(
                    value.len() <= 40 && !value.contains(char::is_control),
                    "Invalid {label}"
                );
                input.push_str(&format!("\n{label}: {value}."));
            }
        }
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

// Only instances explicitly started for this draft belong to ACE. A user-loaded
// model is addressed by its instance ID and never unloaded by this guard.
struct StudioLoad(String);

impl StudioLoad {
    fn start(model: &str) -> Result<Self> {
        if cfg!(target_os = "macos")
            && let Ok(report) = std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", "kern.memorystatus_vm_pressure_level"])
                .output()
            && report.status.success()
        {
            ensure!(
                String::from_utf8_lossy(&report.stdout).trim() == "1",
                "macOS reports elevated memory pressure. Wait before loading a new LM Studio writer."
            );
        }
        let result: Value = agent(150)
            .post(format!("{LM_STUDIO}/api/v1/models/load"))
            .send_json(json!({"model":model,"context_length":4096,"echo_load_config":true}))
            .context("LM Studio could not load the selected writer. Check its server and model settings.")?
            .body_mut()
            .read_json()?;
        ensure!(
            result["status"] == "loaded",
            "LM Studio did not load the requested model"
        );
        let id = result["instance_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .context("LM Studio did not return a model instance")?;
        Ok(Self(id.to_owned()))
    }
}

impl Drop for StudioLoad {
    fn drop(&mut self) {
        if agent(15)
            .post(format!("{LM_STUDIO}/api/v1/models/unload"))
            .send_json(json!({"instance_id":self.0}))
            .is_err()
        {
            eprintln!("LM Studio could not release the local songwriter instance");
        }
    }
}

fn local_result(mode: Mode, result: &Value) -> Result<Value> {
    let choice = &result["choices"][0];
    ensure!(
        result["done_reason"] != "length"
            && choice["finish_reason"] != "length"
            && choice["message"]["refusal"].is_null(),
        "Draft incomplete. Shorten the request or choose another model."
    );
    let text = choice["message"]["content"]
        .as_str()
        .or_else(|| result["message"]["content"].as_str());
    parse(
        mode,
        text.filter(|s| !s.trim().is_empty()).context(
            "The writer returned no final answer. Check the model's reasoning settings.",
        )?,
    )
}

fn studio_body(entry: &Value, model: &str, messages: Value, schema: Value) -> Value {
    let mut body = json!({
        "model":model,"messages":messages,"max_tokens":1800,"temperature":0.8,"stream":false,
        "response_format":{"type":"json_schema","json_schema":{"name":"song","strict":true,"schema":schema}}
    });
    // Qwen 4 can finish constrained decoding with an empty final message if
    // reasoning is enabled. Only opt out if the model advertises that option.
    if entry["reasoning_off"] == true {
        body["reasoning_effort"] = json!("none");
    }
    body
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
    if matches!(provider, "OpenAI" | "Claude") {
        return hosted(provider, model, &prompt(data, mode)?, mode, data);
    }
    let idea = local_prompt(data, mode)?;
    let mut entries = scan(provider)?;
    let state = if provider == "Ollama" {
        running_ollama()
    } else {
        None
    };
    inspect(&mut entries, state, available_memory());
    let entry = entries
        .iter()
        .find(|e| e["id"] == model)
        .context("Refresh the model list and select an installed writer")?;
    ensure!(
        entry["available"] == true || entry["required_bytes"].is_null(),
        "Not enough free memory. Refresh the model list or choose a smaller writer."
    );
    ensure!(
        eligible(entry, data),
        "The selected model changed. Refresh and confirm the model."
    );
    let instance = if entry["loadable"] == true {
        Some(StudioLoad::start(model)?)
    } else {
        None
    };
    let model = instance.as_ref().map_or(model, |i| i.0.as_str());
    let messages =
        json!([{"role":"system","content":mode.instructions()},{"role":"user","content":idea}]);
    let schema = mode.local_schema();
    let (url, body) = if provider == "LM Studio" {
        (
            format!("{LM_STUDIO}/v1/chat/completions"),
            studio_body(entry, model, messages, schema),
        )
    } else {
        let mut body = json!({"model":model,"messages":messages,"think":false,
            "stream":false,"format":schema,"options":{"num_predict":1800,"temperature":0.8}});
        if entry["loaded"] == false {
            body["keep_alive"] = json!(0);
            body["options"]["num_ctx"] = json!(4096);
        }
        (format!("{OLLAMA}/api/chat"), body)
    };
    let result: Value = agent(180)
        .post(url)
        .send_json(body)
        .with_context(|| {
            format!("{provider} could not draft with {model}. Check the local server and model.")
        })?
        .body_mut()
        .read_json()?;
    local_result(mode, &result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_report_excludes_wired_and_active_pages() {
        let report = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages active: 150.\nPages inactive: 20.\nPages speculative: 5.\nPages wired down: 8.";
        assert_eq!(memory_report(report), Some(35 * 16384));
        assert_eq!(memory_report("unavailable"), None);
    }

    #[test]
    fn studio_reasoning_controls_follow_the_model_for_cold_and_loaded_instances() {
        let mut model = json!({"type":"llm","key":"qwen4","capabilities":{"reasoning":{"allowed_options":["off","low","high"],"default":"high"}}});
        for instances in [json!([]), json!([{"id":"user-loaded"}])] {
            model["loaded_instances"] = instances;
            let catalog = json!({"models":[model,{"type":"llm","key":"other"}]});
            let entries = choices("LM Studio", &catalog);
            assert_eq!(entries[0]["reasoning_off"], true);
            assert!(entries[1]["reasoning_off"].is_null());
            let body = studio_body(
                &entries[0],
                "active-id",
                json!([]),
                Mode::Song.local_schema(),
            );
            assert_eq!(body["model"], "active-id");
            assert_eq!(body["reasoning_effort"], "none");
            assert_eq!(body["response_format"]["json_schema"]["strict"], true);
            assert!(
                studio_body(&entries[1], "other", json!([]), Mode::Song.local_schema())
                    .get("reasoning_effort")
                    .is_none()
            );
        }
        let empty = json!({"choices":[{"finish_reason":"stop","message":{"content":"","reasoning_content":"private"}}]});
        assert!(
            local_result(Mode::Song, &empty)
                .unwrap_err()
                .to_string()
                .contains("final answer")
        );
    }

    #[test]
    fn studio_uses_its_own_load_guardrails_and_preserves_explicit_variants() {
        let catalog = json!({"models":[{"type":"llm","key":"qwen4","size_bytes":59_897_108_326u64,"selected_variant":"qwen4@8bit"}]});
        let mut entries = choices("LM Studio", &catalog);
        let entry = &mut entries[0];
        assert_eq!(entry["variant"], "qwen4@8bit");
        budget(entry, Some(58 << 30));
        assert_eq!(entry["available"], true);
        assert!(entry.get("required_bytes").is_none());
        assert_eq!(entry["loadable"], true);
        assert!(!eligible(
            entry,
            &json!({"model":"qwen4","load":true,"variant":"qwen4@q4"})
        ));
        assert!(!eligible(
            entry,
            &json!({"model":"qwen4","variant":"qwen4@8bit"})
        ));
        assert!(eligible(
            entry,
            &json!({"model":"qwen4","load":true,"variant":"qwen4@8bit"})
        ));
        entry["loaded"] = json!(true);
        budget(entry, Some(1));
        assert_eq!(entry["available"], true);
        assert_ne!(entry["loadable"], true);
        let mut ollama = json!({"id":"other","size_bytes":59_897_108_326u64,"loaded":false});
        budget(&mut ollama, Some(42 << 30));
        assert_eq!(ollama["available"], false);
        assert_eq!(ollama["loadable"], false);
    }

    #[test]
    fn local_settings_are_validated_and_do_not_leak_into_hosted_prompts() {
        let mut input =
            json!({"idea":"jazz","max_duration":"74","keyscale":"Eb major","timesignature":"3/4"});
        let request = local_prompt(&input, Mode::Song).unwrap();
        assert!(request.contains("74") && request.contains("Eb major") && request.contains("3/4"));
        assert!(!prompt(&input, Mode::Song).unwrap().contains("Eb major"));
        input["max_duration"] = json!("NaN");
        assert!(local_prompt(&input, Mode::Song).is_err());
        let song=parse(Mode::Song,r#"{"style":"Rap","lyrics":"Voice","bpm":98,"duration":50,"timesignature":"4/4","keyscale":"F# minor"}"#).unwrap();
        assert_eq!(song["keyscale"], "F# minor");
        assert_eq!(song["timesignature"], "4/4");
        assert_eq!(song["bpm"], 98);
        assert_eq!(song["duration"], 50);
        let cue = parse(
            Mode::Instrumental,
            r#"{"style":"Ambient","bpm":999,"duration":-2,"timesignature":"7/0","keyscale":"Hi"}"#,
        )
        .unwrap();
        assert_eq!(cue, json!({"style":"Ambient","lyrics":""}));
        assert!(
            local_result(
                Mode::Instrumental,
                &json!({"done_reason":"length","message":{"content":"{\"style\":\"test\"}"}})
            )
            .is_err()
        );
    }

    #[test]
    fn only_local_text_models_are_selectable() {
        let catalog = json!({"models":[{"type":"llm","key":"qwen","size_bytes":59000000000_u64},{"type":"embedding","key":"vector"},
            {"name":"local:4b","size":2_400_000_000_u64},{"name":"remote","remote_host":"example.org"},{"name":"foo:cloud"},{"name":"embed"}]});
        assert_eq!(
            choices("LM Studio", &catalog),
            [
                json!({"id":"qwen","key":"qwen","variant":null,"bits":null,"available":false,"loaded":false,"size_bytes":59000000000_u64})
            ]
        );
        let loaded =
            json!({"models":[{"type":"llm","key":"qwen","loaded_instances":[{"id":"small"}]}]});
        assert_eq!(
            choices("LM Studio", &loaded),
            [json!({"id":"small","key":"qwen","available":true,"loaded":true,"size_bytes":null})]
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
    fn remove_printed_rhyme_schemes_without_losing_headings_or_ad_libs() {
        let sample = "[Verse]\nSide one (A)\nSong done (A)\n\n[Hook]\nSing in the rain (B)\nLast train (B)\n(Oh yeah)";
        let text = json!({"style":"rap","lyrics":sample}).to_string();
        assert_eq!(
            parse(Mode::Song, &text).unwrap()["lyrics"],
            "[Verse]\nSide one\nSong done\n\n[Hook]\nSing in the rain\nLast train\n(Oh yeah)"
        );
        for keep in [
            "[A]\nCount to three (hey)\nPlay an (A)",
            "Word (A)\nEnd (B)",
            "踊る (hey)\n走る (hey)",
        ] {
            let text = json!({"lyrics":keep}).to_string();
            assert_eq!(parse(Mode::Rewrite, &text).unwrap()["lyrics"], keep);
        }
    }

    #[test]
    fn hosted_requests_are_explicit_and_include_the_theme_and_rhyme() {
        let data = json!({"provider":"OpenAI","model":"gpt-4.1-mini","idea":"rap","theme":"home","rhyme":"abab"});
        assert!(draft(&data).unwrap_err().to_string().contains("Confirm"));
        let input = prompt(&data, Mode::Song).unwrap();
        assert!(input.contains("home") && input.contains("lines 1 and 3"));
        for provider in ["OpenAI", "Claude"] {
            let body = hosted_body(provider, "test", &input, Mode::Song).unwrap();
            assert!(body.to_string().contains("lines 1 and 3"));
            assert!(body.to_string().contains("[Outro]"));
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
        assert!(Mode::Instrumental.instructions().contains("fades to silence"));
        assert!(
            input.contains("42.5 seconds")
                && input.contains("88 BPM")
                && input.contains("night train")
        );
        assert!(!input.contains("private verse") && !input.contains("couplets"));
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
        assert!(!Mode::Rewrite.instructions().contains("[Outro]"));
        assert!(input.contains("A silver moon") && input.contains("lines 1 and 3"));
        assert!(!input.contains("untouched") && !input.contains("unrelated"));
        assert_eq!(Mode::Rewrite.schema()["required"], json!(["lyrics"]));
        assert!(prompt(&json!({"idea":"quieter"}), Mode::Rewrite).is_err());
        let output = parse(Mode::Rewrite, r#"{"lyrics":"A quiet sky"}"#).unwrap();
        assert_eq!(output, json!({"style":"","lyrics":"A quiet sky"}));
    }
}
