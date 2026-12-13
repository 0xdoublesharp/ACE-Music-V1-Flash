//! Place a local WAV on a Voicebox DS Studio timeline. Never take an endpoint
//! or a filesystem path from the browser.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs::File, io::Read, path::Path, time::Duration};
use ureq::{Agent, Body, SendBody, http::Response};
use uuid::Uuid;

const PORT: u16 = 17593;
const VOICEBOX: &str = "com.doublesharp.voicebox.ds";
const MAX_FILE: u64 = 200 * 1024 * 1024;
const CHANGED: &str = "The Voicebox DS project changed. Check its timeline and refresh the project list before sending again.";

#[derive(Deserialize, Serialize)]
struct Project {
    id: String,
    name: String,
    revision: u64,
}

#[derive(Deserialize, Serialize)]
struct Projects {
    items: Vec<Project>,
}

struct Studio {
    agent: Agent,
    projects_url: String,
}

impl Studio {
    fn connect(port: u16) -> Result<Self> {
        let agent: Agent = Agent::config_builder()
            .max_redirects(0)
            .proxy(None)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(5)))
            .build()
            .into();
        let base = format!("http://127.0.0.1:{port}");
        let response = agent
            .get(format!("{base}/health"))
            .call()
            .context("Open Voicebox DS on this computer and refresh the project list.")?;
        ensure!(
            response.status().is_success()
                && response
                    .headers()
                    .get("X-Voicebox-Application")
                    .is_some_and(|id| id == VOICEBOX),
            "The local service did not identify itself as Voicebox DS."
        );
        Ok(Self {
            agent,
            projects_url: format!("{base}/studio/v1/projects"),
        })
    }

    fn list(&self) -> Result<Projects> {
        let response = self
            .agent
            .get(&self.projects_url)
            .call()
            .context("Could not reach Voicebox DS. Refresh the project list.")?;
        read_reply(response)
    }

    fn send(&self, data: &Value, wav: &Path) -> Result<Value> {
        let project_id = data["project_id"].as_str().unwrap_or_default();
        ensure!(
            Uuid::try_parse(project_id).is_ok_and(|id| id.to_string() == project_id),
            "Choose a Voicebox DS project."
        );
        let revision = data["revision"]
            .as_u64()
            .context("Refresh the Voicebox DS project list.")?;
        let start_sample = data["start_sample"]
            .as_u64()
            .context("Choose a valid timeline position.")?;
        let name = data["name"].as_str().unwrap_or_default().trim();
        ensure!(!name.is_empty(), "Name the music track.");
        let operation_id = data["operation_id"].as_str().unwrap_or_default();
        ensure!(!operation_id.trim().is_empty(), "Missing handoff ID.");
        let mut file = File::open(wav).context("Could not open the rendered WAV.")?;
        let size = file.metadata()?.len();
        ensure!(
            size <= MAX_FILE,
            "Voicebox DS accepts audio files up to 200 MiB."
        );
        ensure!(size > 0, "The rendered WAV is empty.");

        // Reject stale selections before uploading. The insert checks the revision
        // again transactionally, with the same operation ID on any retry.
        let project = self
            .list()?
            .items
            .into_iter()
            .find(|item| item.id == project_id)
            .context("Voicebox DS project not found. Refresh the project list.")?;
        ensure!(project.revision == revision, CHANGED);
        let url = format!("{}/{project_id}", self.projects_url);
        let boundary = Uuid::new_v4().to_string();
        let head = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"music.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        );
        let tail = format!("\r\n--{boundary}--\r\n");
        let len = size + (head.len() + tail.len()) as u64;
        let mut body = head.as_bytes().chain(&mut file).chain(tail.as_bytes());
        let response = self
            .agent
            .post(format!("{url}/assets"))
            .header(
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .header("Content-Length", len.to_string())
            .config()
            .timeout_global(Some(Duration::from_secs(120)))
            .build()
            .send(SendBody::from_reader(&mut body))
            .context("Voicebox DS did not confirm the upload. No timeline command was sent.")?;
        #[derive(Deserialize)]
        struct Asset {
            id: String,
        }
        let asset: Asset = read_reply(response)?;
        ensure!(
            !asset.id.is_empty(),
            "Voicebox DS did not return an audio asset ID."
        );
        let response = self.agent.post(format!("{url}/commands"))
            .header("X-Studio-Projection", "compact")
            .config().timeout_global(Some(Duration::from_secs(30))).build()
            .send_json(json!({
                "operation_id":operation_id, "expected_revision":revision, "type":"insert_asset",
                "payload":{"asset_id":asset.id, "name":name, "kind":"music", "start_sample":start_sample}
            }))
            .context("Voicebox DS did not confirm the insert. Check the timeline before retrying.")?;
        let updated: Project = read_reply(response)?;
        ensure!(
            updated.id == project_id && revision.checked_add(1) == Some(updated.revision),
            "Unexpected Voicebox DS confirmation. Check the timeline before retrying."
        );
        Ok(
            json!({"project_id":project_id, "revision":updated.revision, "asset_id":asset.id,
            "operation_id":operation_id, "start_sample":start_sample}),
        )
    }
}

fn read_reply<T: serde::de::DeserializeOwned>(mut response: Response<Body>) -> Result<T> {
    match response.status().as_u16() {
        200..=299 => response
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_json()
            .context("Unexpected Voicebox DS response. Check the project before retrying."),
        409 => bail!(CHANGED),
        413 => bail!("Voicebox DS accepts audio files up to 200 MiB."),
        status => bail!("Voicebox DS returned HTTP {status}. Check the project before retrying."),
    }
}

pub(super) fn projects() -> Result<Value> {
    Ok(serde_json::to_value(Studio::connect(PORT)?.list()?)?)
}

// Only pass the narration and its timing to the local editor. Never send
// Voicebox paths, history, job requests or unrelated tracks to the page.
fn narration(project: &Value) -> Result<Value> {
    let doc = &project["document"];
    let rate = doc["sample_rate"]
        .as_u64()
        .filter(|x| *x > 0)
        .context("Missing sample rate")?;
    let assets = project["assets"]
        .as_array()
        .context("Missing audio list")?
        .iter()
        .filter_map(|asset| Some((asset["id"].as_str()?, asset)))
        .collect::<std::collections::HashMap<_, _>>();
    let mut bounds = std::collections::HashMap::<&str, (u64, u64)>::new();
    for clip in doc["clips"].as_array().context("Missing timeline")? {
        let Some(id) = clip["passage_id"].as_str() else {
            continue;
        };
        let asset = assets
            .get(clip["asset_id"].as_str().unwrap_or_default())
            .context("Missing narration recording")?;
        let frames = asset["frames"].as_u64().context("Missing audio length")?;
        let hz = asset["sample_rate"]
            .as_u64()
            .filter(|x| *x > 0)
            .context("Missing recording rate")?;
        let length = (frames as f64 * rate as f64 / hz as f64).round() as u64;
        let start = clip["start_sample"]
            .as_u64()
            .context("Missing clip position")?;
        let duration = length
            .checked_sub(clip["trim_start_sample"].as_u64().unwrap_or_default())
            .and_then(|v| v.checked_sub(clip["trim_end_sample"].as_u64().unwrap_or_default()))
            .context("Invalid trim")?;
        let end = start
            .checked_add(duration)
            .context("Invalid narration length")?;
        bounds
            .entry(id)
            .and_modify(|p| *p = (p.0.min(start), p.1.max(end)))
            .or_insert((start, end));
    }
    let mut items = Vec::new();
    for passage in doc["passages"].as_array().context("Missing passages")? {
        let mut item = json!({"text":passage["text"], "chapter":passage["chapter"]});
        if let Some(&(a, b)) = bounds.get(passage["id"].as_str().unwrap_or_default()) {
            item["start"] = json!(a as f64 / rate as f64);
            item["end"] = json!(b as f64 / rate as f64);
        }
        items.push(item);
    }
    ensure!(
        !items.is_empty(),
        "Add a script to this Voicebox DS project first."
    );
    Ok(json!({"passages":items,"revision":project["revision"]}))
}

pub(super) fn score(project: &str) -> Result<Value> {
    read_score(project, PORT)
}

fn read_score(project: &str, port: u16) -> Result<Value> {
    ensure!(
        Uuid::try_parse(project).is_ok_and(|id| id.to_string() == project),
        "Choose a Voicebox DS project."
    );
    let studio = Studio::connect(port)?;
    let response = studio
        .agent
        .get(format!("{}/{project}?compact=true", studio.projects_url))
        .call()?;
    let doc: Value = read_reply(response)?;
    ensure!(doc["id"] == project, "Unexpected Voicebox DS project.");
    narration(&doc)
}

pub(super) fn send(data: &Value, wav: &Path) -> Result<Value> {
    Studio::connect(PORT)?.send(data, wav)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread::{self, JoinHandle};

    const ID: &str = "cab1cb04-a7e7-4cb3-81b6-11c02732865c";
    const HEALTH: &str = "200 OK\r\nX-Voicebox-Application: com.doublesharp.voicebox.ds";

    #[test]
    fn score_uses_exact_trimmed_bounds_and_only_narration() -> Result<()> {
        let result = narration(&json!({"revision":3,"document":{"sample_rate":48000,
            "passages":[{"id":"x","text":"Rain","chapter":"Opening","private":"notes"},{"id":"y","text":"Snow"}],
            "clips":[{"passage_id":"x","asset_id":"a","start_sample":48000,"trim_start_sample":4000,"trim_end_sample":8000},
            {"passage_id":"x","asset_id":"a","start_sample":0},{"passage_id":null,"asset_id":"b"}]},
            "assets":[{"id":"a","sample_rate":44100,"frames":44100}]}))?;
        assert_eq!(
            result["passages"][0],
            json!({"text":"Rain","chapter":"Opening","start":0.0,"end":1.75})
        );
        assert!(result["passages"][1].get("start").is_none());
        Ok(())
    }

    fn project(revision: u64) -> Value {
        json!({"id":ID, "name":"Book", "revision":revision, "client_label":"Private"})
    }

    fn mock(replies: Vec<(&'static str, Value)>) -> (u16, JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, response) in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&stream);
                let mut request = String::new();
                while reader.read_line(&mut request).unwrap() > 2 {}
                let length = request
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or_default();
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                request.push_str(std::str::from_utf8(&body).unwrap());
                requests.push(request);
                let text = response.to_string();
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                )
                .unwrap();
            }
            requests
        });
        (port, handle)
    }

    #[test]
    fn reads_a_compact_authenticated_local_project_without_mutating_it() -> Result<()> {
        let (port, handle) = mock(vec![
            (HEALTH, json!({})),
            (
                "200 OK",
                json!({"id":ID,"document":{"sample_rate":48000,
                "passages":[{"id":"x","text":"Early morning"}],"clips":[]},"assets":[]}),
            ),
        ]);
        assert!(read_score("../", port).is_err());
        assert_eq!(
            read_score(ID, port)?["passages"][0]["text"],
            "Early morning"
        );
        let requests = handle.join().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[1].starts_with(&format!("GET /studio/v1/projects/{ID}?compact=true ")));
        Ok(())
    }

    #[test]
    fn rejects_wrong_identity_and_redirects() {
        for reply in [
            "200 OK\r\nX-Voicebox-Application: other",
            "302 Found\r\nLocation: /redirect\r\nX-Voicebox-Application: com.doublesharp.voicebox.ds",
        ] {
            let (port, handle) = mock(vec![(reply, json!({}))]);
            assert!(Studio::connect(port).is_err());
            assert_eq!(handle.join().unwrap().len(), 1);
        }
    }

    #[test]
    fn sends_one_wav_and_places_it_on_the_music_timeline() {
        let (port, handle) = mock(vec![
            (HEALTH, json!({})),
            ("200 OK", json!({"items":[project(7)]})),
            ("200 OK", json!({"items":[project(7)]})),
            ("200 OK", json!({"id":"asset"})),
            ("200 OK", project(8)),
            ("200 OK", json!({"items":[project(8)]})),
        ]);
        let studio = Studio::connect(port).unwrap();
        let listed = serde_json::to_value(studio.list().unwrap()).unwrap();
        assert_eq!(
            listed,
            json!({"items":[{"id":ID,"name":"Book","revision":7}]})
        );
        let wav = std::env::temp_dir().join(format!("voicebox-{}.wav", Uuid::new_v4()));
        std::fs::write(&wav, b"RIFF\0\0\0\0WAVE").unwrap();
        let data = json!({"project_id":ID,"name":"Opening","revision":7,"operation_id":"cue-1","start_sample":48000});
        let sent = studio.send(&data, &wav).unwrap();
        assert_eq!(sent["revision"], 8);
        assert_eq!(studio.send(&data, &wav).unwrap_err().to_string(), CHANGED);
        std::fs::remove_file(wav).unwrap();
        let requests = handle.join().unwrap();
        assert!(requests[0].starts_with("GET /health "));
        assert!(requests[3].starts_with(&format!("POST /studio/v1/projects/{ID}/assets ")));
        assert!(requests[3].contains("name=\"file\"; filename=\"music.wav\""));
        assert!(requests[3].contains("\r\n\r\nRIFF\0\0\0\0WAVE\r\n--"));
        assert!(requests[4].starts_with(&format!("POST /studio/v1/projects/{ID}/commands ")));
        let body: Value =
            serde_json::from_str(requests[4].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            body,
            json!({"operation_id":"cue-1","expected_revision":7,"type":"insert_asset",
            "payload":{"asset_id":"asset","name":"Opening","kind":"music","start_sample":48000}})
        );
    }
}
