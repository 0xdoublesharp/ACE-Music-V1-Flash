//! Offline dictation from a local Whisper cache. No audio files or downloads.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

pub(super) const MAX_BYTES: usize = 30 * 16000 * 2;
const MODELS: &[&str] = &[
    "openai/whisper-large-v3",
    "openai/whisper-large-v3-turbo",
    "openai/whisper-large-v2",
    "openai/whisper-medium",
    "openai/whisper-small",
    "openai/whisper-base",
    "openai/whisper-tiny",
];
const REQUIRED: [&str; 6] = [
    "model.safetensors",
    "config.json",
    "generation_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "preprocessor_config.json",
];

fn cache() -> PathBuf {
    env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            env::var_os("HF_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| crate::service::home().join(".cache/huggingface"))
                .join("hub")
        })
}

// Use an existing local runtime. No model, interpreter or directory can be
// specified by a client beyond selecting an entry in MODELS.
fn interpreter(settings: &Value) -> Option<PathBuf> {
    env::var_os("ACEMUSIC_DICTATION_PYTHON")
        .map(PathBuf::from)
        .or_else(|| {
            let folder = Path::new(settings["sheetsage2"].as_str()?);
            Some(folder.join(if cfg!(windows) {
                ".venv/Scripts/python.exe"
            } else {
                ".venv/bin/python"
            }))
        })
        .filter(|p| p.is_absolute() && p.is_file())
}

fn find(root: &Path, model: &str) -> Option<PathBuf> {
    if !MODELS.contains(&model) {
        return None;
    }
    let dir = root.join(format!("models--{}", model.replace('/', "--")));
    let hash = fs::read_to_string(dir.join("refs/main")).ok()?;
    let hash = hash.trim();
    if hash.len() != 40 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let path = dir.join("snapshots").join(hash);
    REQUIRED
        .iter()
        .all(|name| path.join(name).is_file())
        .then_some(path)
}

pub(super) fn models(settings: &Value) -> Value {
    let root = cache();
    let models: Vec<_> = MODELS
        .iter()
        .filter(|id| find(&root, id).is_some())
        .collect();
    json!({"models":models,"runtime":interpreter(settings).is_some()})
}

fn validate(bytes: &[u8]) -> Result<()> {
    ensure!(
        (8000..=MAX_BYTES).contains(&bytes.len()) && bytes.len().is_multiple_of(2),
        "Record between 0.25 and 30 seconds of mono 16 kHz audio"
    );
    ensure!(
        bytes
            .as_chunks::<2>()
            .0
            .iter()
            .filter(|p| i16::from_le_bytes([p[0], p[1]]).unsigned_abs() > 64)
            .nth(159)
            .is_some(),
        "No speech detected. Check your microphone and try again."
    );
    Ok(())
}

pub(super) fn transcribe(settings: &Value, model: &str, bytes: &[u8]) -> Result<Value> {
    validate(bytes)?;
    let python = interpreter(settings).context("Set up a local Whisper Python environment")?;
    let path = find(&cache(), model).context("Choose an installed Whisper model")?;
    // FP32 CPU inference avoids half-precision corruption on Apple GPUs.
    let weights = fs::metadata(path.join("model.safetensors"))?.len();
    if let Some(free) = super::songwriter::available_memory() {
        ensure!(
            free > weights.saturating_mul(3).saturating_add(2 << 30),
            "Free some memory or choose a smaller speech model."
        );
    }
    let mut child = Command::new(python)
        .args(["-I", "-B", "-c", include_str!("dictate.py")])
        .arg(path)
        .env("HF_HUB_OFFLINE", "1")
        .env("TRANSFORMERS_OFFLINE", "1")
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().context("Missing audio pipe")?;
    // The timeout includes imports and pipe writes, even if the interpreter hangs.
    let output = std::thread::scope(|scope| -> Result<_> {
        let send = scope.spawn(move || stdin.write_all(bytes));
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if start.elapsed() < Duration::from_secs(120) => {
                    std::thread::sleep(Duration::from_millis(75))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    bail!("Local transcription timed out");
                }
            }
        }
        let output = child.wait_with_output()?;
        ensure!(
            output.status.success() && matches!(send.join(), Ok(Ok(()))),
            "Whisper couldn't transcribe. Check the local Python environment and model files."
        );
        Ok(output)
    })?;
    let text = std::str::from_utf8(&output.stdout)?.trim();
    ensure!(
        text.chars().any(char::is_alphanumeric),
        "No speech recognized. Try recording again."
    );
    Ok(json!({"model":model,"text":text}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_input_is_bounded_and_silence_never_reaches_whisper() {
        assert!(validate(&[1; 3000]).is_err());
        assert!(validate(&[1; 32001]).is_err());
        assert!(validate(&vec![0; 32000]).is_err());
        assert!(validate(&vec![4; MAX_BYTES + 2]).is_err());
        assert!(validate(&vec![4; MAX_BYTES]).is_ok());
    }

    #[test]
    fn discover_only_complete_snapshots_for_known_models() -> Result<()> {
        let dir = std::env::temp_dir().join(super::super::new_id());
        let base = dir.join("models--openai--whisper-large-v3");
        let snapshot = base.join("snapshots").join("a".repeat(40));
        fs::create_dir_all(base.join("refs"))?;
        fs::create_dir_all(&snapshot)?;
        fs::write(base.join("refs/main"), "a".repeat(40))?;
        assert!(find(&dir, "openai/whisper-large-v3").is_none());
        for name in REQUIRED {
            fs::write(snapshot.join(name), "test")?;
        }
        assert_eq!(find(&dir, "openai/whisper-large-v3"), Some(snapshot));
        assert!(find(&dir, "../openai/whisper-large-v3").is_none());
        fs::write(base.join("refs/main"), "../../outside")?;
        assert!(find(&dir, "openai/whisper-large-v3").is_none());
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
