//! DS sidecars extend workspaces without changing portable ACE session files.
mod studio;
use super::{App, api::Reply, new_id, store::Store, voicebox};
use anyhow::{Context, Result, ensure};
use axum::{body::Bytes, http::HeaderMap};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::Path,
    time::{Duration, Instant, SystemTime},
};
pub(super) use studio::{separate, waveform};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cue {
    id: String,
    name: String,
    brief: String,
    song: String,
    start: f64,
    length: f64,
    fade: f64,
    level: f64,
    #[serde(default)]
    offset: f64,
    #[serde(default)]
    pan: f64,
    #[serde(default)]
    track: Bus,
    #[serde(default)]
    muted: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    automation: Vec<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    patch: Option<Patch>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    part: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    song: String,
    start: f64,
    end: f64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Effects {
    low: f64,
    mid: f64,
    high: f64,
    compression: f64,
    room: f64,
}

#[derive(Default, Copy, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Bus {
    #[default]
    Music,
    Voice,
    Sfx,
}

#[derive(Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Mix {
    music: f64,
    voice: f64,
    sfx: f64,
    master: f64,
    duck: f64,
    protect: bool,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    effects: BTreeMap<String, Effects>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ceiling: Option<f64>,
}

impl Default for Mix {
    fn default() -> Self {
        Self {
            music: 0.,
            voice: 0.,
            sfx: 0.,
            master: 0.,
            duck: 0.,
            protect: true,
            effects: BTreeMap::new(),
            ceiling: None,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    revision: u64,
    kind: String,
    notes: String,
    selected: String,
    cues: Vec<Cue>,
    #[serde(default)]
    mix: Mix,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fps: Option<String>,
    draft: BTreeMap<String, String>,
}

fn samples(seconds: f64) -> u64 {
    (seconds * 48000.0).round() as u64
}

pub(super) fn workspace_id(id: &str) -> bool {
    id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn load(store: &Store, workspace: &str) -> Result<(String, Project)> {
    let library = store.document("library", json!({"workspaces":[]}))?;
    ensure!(
        workspace == "default"
            || (workspace_id(workspace)
                && library["workspaces"]
                    .as_array()
                    .context("Invalid library")?
                    .iter()
                    .any(|item| item["id"] == workspace)),
        "Unknown project"
    );
    let file = format!("ds-project-{workspace}");
    let document = store.document(
        &file,
        json!({"revision":0,"kind":"music","notes":"","selected":"","cues":[],"draft":{}}),
    )?;
    Ok((file, serde_json::from_value(document)?))
}

impl Project {
    fn validate(&self) -> Result<()> {
        ensure!(
            matches!(
                self.kind.as_str(),
                "music" | "audiobook" | "video" | "podcast"
            ),
            "Invalid project type"
        );
        ensure!(
            self.cues.len() <= 256 && self.notes.len() <= 32768,
            "Project exceeds the cue or notes limit"
        );
        let mix = &self.mix;
        ensure!(
            matches!(
                self.fps.as_deref(),
                None | Some(
                    "24000/1001" | "24" | "25" | "30000/1001" | "30" | "50" | "60000/1001" | "60"
                )
            ),
            "Unsupported frame rate"
        );
        ensure!(
            mix.ceiling.is_none_or(|peak| (-12.0..=0.).contains(&peak)),
            "Check master ceiling"
        );
        for (bus, fx) in &mix.effects {
            ensure!(
                matches!(bus.as_str(), "music" | "voice" | "sfx")
                    && [fx.low, fx.mid, fx.high]
                        .iter()
                        .all(|db| (-12.0..=12.).contains(db))
                    && [fx.compression, fx.room]
                        .iter()
                        .all(|amount| (0.0..=100.).contains(amount)),
                "Check track processing"
            );
        }
        ensure!(
            [mix.music, mix.voice, mix.sfx, mix.master]
                .iter()
                .all(|gain| (-60.0..=12.0).contains(gain))
                && (0.0..=24.0).contains(&mix.duck),
            "Check bus levels and narration ducking"
        );
        let mut ids = HashSet::new();
        for cue in &self.cues {
            ensure!(
                matches!(cue.part.as_str(), "" | "vocals" | "instrumental"),
                "Check the separated track"
            );
            ensure!(
                cue.automation.len() <= 128
                    && cue
                        .automation
                        .iter()
                        .all(|[at, db]| (0.0..=cue.length).contains(at)
                            && (-60.0..=12.).contains(db))
                    && cue
                        .automation
                        .windows(2)
                        .all(|pair| samples(pair[0][0]) < samples(pair[1][0])),
                "Check cue volume points"
            );
            if let Some(patch) = &cue.patch {
                ensure!(
                    super::valid_id(&patch.song)
                        && patch.start >= 0.
                        && patch.end <= cue.length
                        && patch.end - patch.start >= 0.079999
                        && !cue.song.is_empty()
                        && cue.part.is_empty(),
                    "Check the replacement range"
                );
            }
            ensure!(
                !cue.id.is_empty() && cue.id.len() <= 64 && ids.insert(&cue.id),
                "Invalid or repeated cue ID"
            );
            ensure!(
                cue.name.len() <= 400 && cue.brief.len() <= 8192,
                "Cue text too long"
            );
            ensure!(
                cue.song.is_empty() || super::valid_id(&cue.song),
                "Invalid take"
            );
            ensure!(
                (0.0..=86400.0).contains(&cue.start)
                    && (0.0..=86400.0).contains(&cue.offset)
                    && (-1.0..=1.0).contains(&cue.pan)
                    && (0.08..=600.0).contains(&cue.length)
                    && (0.0..=cue.length / 2.).contains(&cue.fade)
                    && (-60.0..=0.0).contains(&cue.level),
                "Check cue timing, fades and volume"
            );
        }
        ensure!(
            self.selected.is_empty() || ids.contains(&self.selected),
            "Unknown cue"
        );
        for key in self.draft.keys() {
            ensure!(
                matches!(
                    key.as_str(),
                    "caption"
                        | "lyrics"
                        | "duration"
                        | "bpm"
                        | "seed"
                        | "output"
                        | "keyscale"
                        | "timesignature"
                        | "writer-idea"
                        | "writer-theme"
                        | "writer-rhyme"
                        | "writer-style"
                        | "writer-lyrics"
                        | "writer-mode"
                ),
                "Unexpected draft field"
            );
        }
        Ok(())
    }
}

pub(super) fn project(store: &Store, workspace: &str, update: Option<Value>) -> Result<Reply> {
    let (file, current) = load(store, workspace)?;
    let Some(data) = update else {
        return Reply::json(serde_json::to_value(current)?);
    };
    let mut next: Project = serde_json::from_value(data)?;
    if next.revision != current.revision {
        let mut reply = Reply::json(
            json!({"error":"This project changed in another window. Save a copy of your draft before reloading."}),
        )?;
        reply.status = 409;
        return Ok(reply);
    }
    next.validate()?;
    next.revision += 1;
    store.put_document(&file, &serde_json::to_value(&next)?)?;
    Reply::json(json!({"revision":next.revision}))
}

// Keep only the last short audition in memory. Long programs stream from
// disk. A hit still requires a current project and unchanged source files.
const CACHE_LIMIT: u64 = 32 * 1024 * 1024;
#[derive(PartialEq)]
struct Source {
    length: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

type Sources = BTreeMap<String, Source>;
impl Source {
    fn from_metadata(meta: fs::Metadata) -> Result<Self> {
        Ok(Self {
            length: meta.len(),
            modified: meta.modified()?,
            #[cfg(unix)]
            identity: {
                use std::os::unix::fs::MetadataExt;
                (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
            },
        })
    }
}
struct Audition {
    created: Instant,
    plan: Value,
    sources: Sources,
    audio: Bytes,
    headers: HeaderMap,
}
fn sources(root: &Path, clips: &[Value]) -> Result<Sources> {
    let mut result = Sources::new();
    for clip in clips
        .iter()
        .flat_map(|item| std::iter::once(item).chain(item.get("patch")))
    {
        let song = clip["song"].as_str().context("Missing take")?;
        if !result.contains_key(song) {
            let meta = fs::metadata(root.join(song).join("audio.f32"))
                .with_context(|| format!("Missing audio for {}", clip["name"]))?;
            ensure!(
                Some(meta.len()) == clip["samples"].as_u64().and_then(|n| n.checked_mul(8)),
                "The recording changed. Refresh the project."
            );
            result.insert(song.to_owned(), Source::from_metadata(meta)?);
        }
        if clip["part"].as_str().is_some_and(|part| !part.is_empty()) {
            let meta = fs::metadata(root.join(song).join("ds-vocals.f32"))
                .context("Separate vocals again")?;
            ensure!(
                meta.len() == result[song].length && meta.modified()? >= result[song].modified,
                "Separate vocals again"
            );
            result.insert(format!("{song}/vocals"), Source::from_metadata(meta)?);
        }
    }
    Ok(result)
}

fn meters(report: &Value) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    let peak = report["peak_db"]
        .as_f64()
        .map_or_else(|| "silent".into(), |db| format!("{db:.2}"));
    let reduction = report["reduction_db"]
        .as_f64()
        .context("Missing peak measurement")?;
    let clipped = report["clipped"]
        .as_u64()
        .context("Missing overload count")?;
    headers.insert("x-ds-peak-db", peak.parse()?);
    headers.insert("x-ds-reduction-db", format!("{reduction:.2}").parse()?);
    headers.insert("x-ds-clipped", clipped.into());
    Ok(headers)
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Output {
    Wav,
    Voicebox,
    Bundle,
}

// Accept only persisted cue timings. A Voicebox send always inserts one cue at
// its absolute start. A local mix includes the silence before the first cue.
pub(super) fn render(app: &App, workspace: &str, data: &Value, output: Output) -> Result<Reply> {
    static RENDER: std::sync::Mutex<Option<Audition>> = std::sync::Mutex::new(None);
    let mut cache = RENDER
        .try_lock()
        .map_err(|_| anyhow::anyhow!("A soundtrack is already rendering"))?;
    let single = data["cue"].as_str().unwrap_or_default();
    let send = output == Output::Voicebox;
    let bundle = output == Output::Bundle;
    ensure!(!send || !single.is_empty(), "Choose one cue to send");
    let stem = data["stem"].as_str().unwrap_or_default();
    ensure!(
        !bundle || (stem.is_empty() && single.is_empty()),
        "Export the whole project for a track archive"
    );
    ensure!(
        matches!(stem, "" | "music" | "voice" | "sfx") && (single.is_empty() || stem.is_empty()),
        "Choose a mix or one track"
    );
    let mix;
    let mut clips = vec![];
    let mut total_samples = 0;
    let mut target = data.clone();
    {
        let store = app.store.lock().unwrap();
        let (_, project) = load(&store, workspace)?;
        ensure!(
            data["revision"] == project.revision,
            "Save project changes before rendering"
        );
        project.validate()?;
        mix = project.mix;
        for cue in project.cues.iter().filter(|cue| {
            if single.is_empty() {
                !cue.muted
            } else {
                single == cue.id
            }
        }) {
            ensure!(!cue.song.is_empty(), "Choose a take for {}", cue.name);
            let job = store
                .job(&cue.song)
                .with_context(|| format!("Choose another take for {}", cue.name))?;
            ensure!(
                job.song["workspace"] == workspace
                    && matches!(job.status.as_str(), "complete" | "stopped"),
                "{} needs a finished take from this project",
                cue.name
            );
            let start = if single.is_empty() {
                samples(cue.start)
            } else {
                0
            };
            let length = samples(cue.length);
            let offset = samples(cue.offset);
            total_samples += length;
            ensure!(
                total_samples <= 48000 * 7200,
                "Export more than two hours of overlapping music one cue at a time"
            );
            ensure!(
                offset + length <= job.samples,
                "Shorten {} or choose a longer take",
                cue.name
            );
            ensure!(
                start + length <= 48000 * 1800,
                "Export timelines longer than 30 minutes one cue at a time"
            );
            let mut clip = json!({
                "song":job.id, "samples":job.samples, "name":cue.name,
                "start":start, "length":length, "level":cue.level, "fade":samples(cue.fade),
                "offset":offset, "pan":cue.pan, "track":cue.track, "part":cue.part,
                "automation":cue.automation.iter().map(|[at,db]|(samples(*at),db)).collect::<Vec<_>>()
            });
            if let Some(patch) = &cue.patch {
                let take = store
                    .job(&patch.song)
                    .context("Choose a replacement take")?;
                let (a, b) = (samples(patch.start), samples(patch.end));
                ensure!(
                    take.song["workspace"] == workspace
                        && matches!(take.status.as_str(), "complete" | "stopped")
                        && take.samples >= b - a,
                    "The replacement must be a finished take long enough for this section"
                );
                clip["patch"] = json!({"song":take.id,"samples":take.samples,"start":a,"end":b});
            }
            clips.push(clip);
            if send {
                ensure!(
                    cue.track == Bus::Music && !cue.muted,
                    "Choose an unmuted music cue for Voicebox DS"
                );
                ensure!(
                    samples(cue.start) + length <= 48000 * 7200,
                    "Voicebox timelines cannot exceed two hours"
                );
                target["start_sample"] = json!(samples(cue.start));
                target["name"] = json!(cue.name);
                target["revision"] = data["voicebox_revision"].clone();
            }
        }
    }
    ensure!(!clips.is_empty(), "Add an unmuted cue before rendering");
    ensure!(
        stem.is_empty() || clips.iter().any(|c| c["track"] == stem),
        "This track has no unmuted cues"
    );
    let input = sources(&app.root, &clips)?;
    let plan = json!({"cues":clips,"mix":mix,"stem":if bundle { "bundle" } else { stem }});
    let title = if stem.is_empty() { "soundtrack" } else { stem };
    let (title, extension, media) = if bundle {
        ("tracks", "zip", "application/zip")
    } else {
        (title, "wav", "audio/wav")
    };
    let download = format!("attachment; filename=\"{title}.{extension}\"");
    if !send
        && let Some(hit) = cache.as_ref()
        && hit.created.elapsed() < Duration::from_secs(90)
        && hit.plan == plan
        && hit.sources == input
    {
        let mut headers = hit.headers.clone();
        headers.insert("x-ds-cache", "hit".parse()?);
        return Ok(Reply {
            status: 200,
            media: media.into(),
            body: hit.audio.clone(),
            file: None,
            remove: false,
            headers,
            download: Some(download),
        });
    }
    *cache = None;
    let file = format!("ds-{}.{extension}", new_id());
    let path = app.root.join(&file);
    let mut output = Reply::file(path.clone(), media, true);
    let mut request = plan.clone();
    request["file"] = json!(file);
    let report = app.engine().call("soundtrack", request)?;
    if send {
        return Reply::json(voicebox::send(&target, &path)?);
    }
    output.headers = meters(&report)?;
    output.download = Some(download);
    if fs::metadata(&path)?.len() <= CACHE_LIMIT {
        let audio = Bytes::from(fs::read(&path)?);
        fs::remove_file(&path)?;
        output.file = None;
        output.body = audio.clone();
        *cache = Some(Audition {
            created: Instant::now(),
            plan,
            sources: input,
            audio,
            headers: output.headers.clone(),
        });
    }
    output.headers.insert("x-ds-cache", "miss".parse()?);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_cues_remain_centered_and_start_at_the_beginning_of_music() -> Result<()> {
        let mut project: Project = serde_json::from_value(json!({
            "kind":"video", "draft":{}, "notes":"", "selected":"a","revision":7,
            "cues":[{"id":"a","name":"Cue","brief":"","song":"","start":2,
                "length":3.0,"fade":0.5,"level":-12}]
        }))?;
        project.validate()?;
        let cue = &project.cues[0];
        assert!(cue.track == Bus::Music && !cue.muted);
        assert_eq!((cue.offset, cue.pan), (0., 0.));
        assert!(project.mix.protect);
        assert_eq!(project.mix.duck, 0.);
        project.cues[0].offset = -1.;
        assert!(project.validate().is_err());
        project.cues[0].offset = 0.125;
        project.cues[0].pan = 1.1;
        assert!(project.validate().is_err());
        project.cues[0].pan = -1.;
        project.mix.duck = 25.;
        assert!(project.validate().is_err());
        project.mix.duck = 14.;
        project.mix.master = 13.;
        assert!(project.validate().is_err());
        project.mix.master = 12.;
        project.validate()
    }

    #[test]
    fn meters_distinguish_silence_from_zero_db_and_report_overloads() -> Result<()> {
        let mut report = json!({"peak_db":null,"reduction_db":0.0,"clipped":0});
        assert_eq!(meters(&report)?["x-ds-peak-db"], "silent");
        report["peak_db"] = json!(0.0);
        assert_eq!(meters(&report)?["x-ds-peak-db"], "0.00");
        let headers = meters(&json!({"peak_db":-1.0,"reduction_db":2.3456,"clipped":246}))?;
        assert_eq!(headers["x-ds-peak-db"], "-1.00");
        assert_eq!(headers["x-ds-reduction-db"], "2.35");
        assert_eq!(headers["x-ds-clipped"], "246");
        Ok(())
    }
    #[test]
    fn dropped_exports_remove_only_the_temporary_render() -> Result<()> {
        let path = std::env::temp_dir().join(new_id());
        fs::write(&path, b"track")?;
        drop(Reply::file(path.clone(), "audio/wav", false));
        assert!(path.exists());
        drop(Reply::file(path.clone(), "audio/wav", true));
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn revisions_protect_drafts_and_no_credentials_can_be_saved() -> Result<()> {
        let root = std::env::temp_dir().join(new_id());
        fs::create_dir_all(&root)?;
        let store = Store::open(&root)?;
        let mut value = serde_json::to_value(load(&store, "default")?.1)?;
        value["draft"] = json!({"lyrics":"first"});
        project(&store, "default", Some(value.clone()))?;
        value["draft"]["lyrics"] = json!("second");
        assert_eq!(project(&store, "default", Some(value.clone()))?.status, 409);
        value["revision"] = json!(1);
        value["draft"]["writer-key"] = json!("do not persist");
        assert!(project(&store, "default", Some(value)).is_err());
        assert_eq!(load(&store, "default")?.1.draft["lyrics"], "first");
        assert!(load(&store, "../library").is_err());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
