//! DS sidecars extend workspaces without changing portable ACE session files.
use super::{App, api::Reply, new_id, store::Store, voicebox};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
};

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
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    revision: u64,
    kind: String,
    notes: String,
    selected: String,
    cues: Vec<Cue>,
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
        let mut ids = HashSet::new();
        for cue in &self.cues {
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

// Accept only persisted cue timings. A Voicebox send always inserts one cue at
// its absolute start. A local mix includes the silence before the first cue.
pub(super) fn render(app: &App, workspace: &str, data: &Value, send: bool) -> Result<Reply> {
    static RENDER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _render = RENDER
        .try_lock()
        .map_err(|_| anyhow::anyhow!("A soundtrack is already rendering"))?;
    let single = data["cue"].as_str().unwrap_or_default();
    ensure!(!send || !single.is_empty(), "Choose one cue to send");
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
        for cue in project
            .cues
            .iter()
            .filter(|cue| single.is_empty() || single == cue.id)
        {
            ensure!(!cue.song.is_empty(), "Choose a take for {}", cue.name);
            let job = store
                .get(&cue.song)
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
            total_samples += length;
            ensure!(
                total_samples <= 48000 * 7200,
                "Export more than two hours of overlapping music one cue at a time"
            );
            ensure!(
                length <= job.samples,
                "Shorten {} or choose a longer take",
                cue.name
            );
            ensure!(
                start + length <= 48000 * 1800,
                "Export timelines longer than 30 minutes one cue at a time"
            );
            clips.push(json!({"song":job.id,"samples":job.samples,"name":cue.name,"start":start,"length":length,"level":cue.level,"fade":samples(cue.fade)}));
            if send {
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
    ensure!(!clips.is_empty(), "Add a cue before rendering");
    let file = format!("ds-{}.wav", new_id());
    let path = app.root.join(&file);
    let result = app
        .engine()
        .call("soundtrack", json!({"file":file,"cues":clips}));
    if result.is_err() || send {
        let output = result.and_then(|_| voicebox::send(&target, &path));
        let _ = fs::remove_file(path);
        return Reply::json(output?);
    }
    let mut reply = Reply::file(path, "audio/wav", true);
    reply.download = Some("attachment; filename=\"soundtrack.wav\"".into());
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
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
