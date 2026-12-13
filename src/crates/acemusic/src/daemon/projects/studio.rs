//! Work with committed workspace audio only. No model or renderer is needed to draw a lane.
use super::{App, Source};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::VecDeque, fs, io::Read, sync::Mutex};

fn take(app: &App, workspace: &str, song: &str) -> Result<Source> {
    ensure!(super::super::valid_id(song), "Invalid take");
    let samples = {
        let store = app.store.lock().unwrap();
        ensure!(
            workspace == "default" || super::workspace_id(workspace),
            "Invalid project"
        );
        let job = store.job(song).context("Take unavailable")?;
        ensure!(
            job.song["workspace"] == workspace
                && matches!(job.status.as_str(), "complete" | "stopped"),
            "Choose a finished take from this project"
        );
        job.samples
    };
    let meta = fs::metadata(app.root.join(song).join("audio.f32"))?;
    ensure!(
        samples > 0 && samples.checked_mul(8) == Some(meta.len()),
        "Recording changed. Refresh the project."
    );
    Source::from_metadata(meta)
}

fn peaks(mut reader: impl Read, frames: u64) -> Result<Vec<u8>> {
    let step = frames.div_ceil(1536);
    let mut buffer = [0u8; 65536];
    let mut result = Vec::new();
    let mut remaining = frames;
    let mut max = 0f32;
    while remaining != 0 {
        let mut count = remaining.min(step);
        remaining -= count;
        let mut peak = 0.0f32;
        while count != 0 {
            let n = count.min((buffer.len() / 8) as u64) as usize;
            reader.read_exact(&mut buffer[..n * 8])?;
            for &sample in buffer[..n * 8].as_chunks::<4>().0 {
                peak = peak.max(f32::from_le_bytes(sample).abs());
            }
            count -= n as u64;
        }
        result.push(peak);
        max = max.max(peak);
    }
    Ok(result
        .into_iter()
        .map(|x| (255.0 * x / max.max(f32::EPSILON)).round() as u8)
        .collect())
}

struct Envelope {
    path: std::path::PathBuf,
    source: Source,
    values: Vec<u8>,
}

pub(in crate::daemon) fn waveform(app: &App, workspace: &str, song: &str) -> Result<Value> {
    static CACHE: Mutex<VecDeque<Envelope>> = Mutex::new(VecDeque::new());
    let source = take(app, workspace, song)?;
    let path = app.root.join(song).join("audio.f32");
    let samples = source.length / 8;
    let reply =
        |values: &[u8]| json!({"samples":samples,"step":samples.div_ceil(1536),"peaks":values});
    if let Some(hit) = CACHE
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.path == path && e.source == source)
    {
        return Ok(reply(&hit.values));
    }
    let reader = std::io::BufReader::with_capacity(131072, fs::File::open(&path)?);
    let values = peaks(reader, samples)?;
    let result = reply(&values);
    let mut cache = CACHE.lock().unwrap();
    cache.truncate(63);
    cache.push_front(Envelope {
        path,
        source,
        values,
    });
    Ok(result)
}

pub(in crate::daemon) fn separate(
    app: &App,
    workspace: &str,
    song: &str,
    request: Option<&Value>,
) -> Result<Value> {
    static WORKER: Mutex<()> = Mutex::new(());
    let source = take(app, workspace, song)?;
    let root = app.root.join(song);
    let stem = root.join("ds-vocals.f32");
    let pending = root.join("ds-vocals.partial");
    if fs::metadata(&stem).is_ok_and(|meta| {
        meta.len() == source.length && meta.modified().is_ok_and(|time| time >= source.modified)
    }) {
        return Ok(json!({"ready":true}));
    }
    let Some(data) = request else {
        return Ok(
            json!({"ready":false,"progress":fs::metadata(pending).map_or(0., |m|m.len() as f64/source.length as f64)}),
        );
    };
    let _worker = WORKER
        .try_lock()
        .map_err(|_| anyhow::anyhow!("Vocal separation already running"))?;
    let _slot = {
        use std::sync::atomic::Ordering;
        let _admission = app.admission.lock().unwrap();
        ensure!(
            !app.assigned.load(Ordering::Acquire)
                && !app.store.lock().unwrap().iter().any(|job| job.enqueued),
            "Wait for music generation to finish before separating vocals."
        );
        super::super::songwriter::reserve_local()?
    };
    ensure!(
        source.length <= 48000 * 8 * 600,
        "Choose a take of ten minutes or less."
    );
    let settings = super::super::saved_settings();
    let folder = std::path::Path::new(
        settings["sheetsage2"]
            .as_str()
            .context("Set up the cover environment first.")?,
    );
    let python = folder.join(if cfg!(windows) {
        ".venv/Scripts/python.exe"
    } else {
        ".venv/bin/python"
    });
    let models = app.launch_options["models"]
        .as_str()
        .context("Choose a model folder first")?;
    // Use a separate CPU process. Releasing it returns the weights and tensors
    // to the OS and keeps the MLX music executor available for playback.
    let output = std::process::Command::new(python)
        .args(["-I", "-B", "-c", include_str!("separate.py"), models])
        .arg(root.join("audio.f32"))
        .arg(&pending)
        .arg(if data["install"] == true {
            "install"
        } else {
            "offline"
        })
        .output()
        .context("Check the Python installation in cover setup.")?;
    let cleanup = super::Reply::file(pending.clone(), "application/octet-stream", true);
    if output.status.code() == Some(42) {
        return Ok(json!({"install":true}));
    }
    ensure!(
        output.status.success(),
        "Vocal separation failed. Check the cover environment, Demucs weights and free disk space."
    );
    ensure!(
        fs::metadata(&pending)?.len() == source.length && source == take(app, workspace, song)?,
        "Recording changed during separation."
    );
    fs::rename(&pending, &stem)?;
    drop(cleanup);
    Ok(json!({"ready":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn waveform_includes_the_final_frame_and_both_channels() -> Result<()> {
        let mut audio = vec![0f32; 3073 * 2];
        audio[0] = -0.5;
        *audio.last_mut().unwrap() = 1.0;
        let bytes: Vec<u8> = audio.into_iter().flat_map(|x| x.to_le_bytes()).collect();
        let envelope = peaks(bytes.as_slice(), 3073)?;
        assert_eq!(
            (envelope.len(), envelope[0], envelope[1024]),
            (1025, 128, 255)
        );
        assert_eq!(peaks(&[0u8; 16][..], 2)?, [0, 0]);
        assert!(peaks(bytes.as_slice(), 3074).is_err());
        Ok(())
    }
}
