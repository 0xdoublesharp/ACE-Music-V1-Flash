# ACE Music DS

ACE Music DS is Double Sharp’s production fork of [ACE Music V1 Flash](https://github.com/ACE-Music/ACE-Music-V1-Flash). It keeps ACE’s music engine, CLI and session layout. A DS project uses one ACE workspace. Its draft, cue sheet and mixer live together in a separate `ds-project-<workspace>.json` beside the sessions.

## Install on an Apple silicon Mac

Open the disk image and drag **ACE Music DS** into Applications. The local build is ad hoc signed for development. It does not include the music weights. The first launch uses the existing ACE model folder, library and Python runtime location. Finish any active work and quit the original ACE Music before starting DS. Both apps share a local service address and settings.

## Score a scene or chapter

1. Open **Projects → New project**. Choose a production type. Use notes for the recurring theme, mood and instruments.
2. Choose **Add cue** for each musical entrance. Set its start and length in seconds. Describe what happens in that scene. **Compose for cue** copies the cue name, brief, project notes and target duration into the composer. Review these fields before drafting. Video, podcast and audiobook projects start with instrumental prompts.
3. In **Songwriter**, check the selected model, add a theme and choose a rhyme scheme. Draft the song, then review the filled fields. The English rhyme and cadence estimates flag lines to review. A section rewrite preserves the rest of the lyrics and checks the line count.
4. Generate the audio. The progress indicators separate work on the song from audio ready to hear. The duration is a target. Check the length of the finished take.
5. Return to **Projects**, choose the cue and select a finished take or use **Use current take**. A take stays in the library when its cue is removed. Import narration and sound effects through the library, then assign each to the appropriate track.

The planner leaves room for a short instrumental outro. To write your own ending, put `[Outro]` on its own line before the last section. The final eighth of each new song fades to silence, up to six seconds within the requested duration. Existing takes and imported recordings stay unchanged.

## Edit the timeline

Drag a waveform to move its cue. Drag either edge to trim it. The left edge moves **Source in** with the cut. A focused clip also moves one frame with each left or right arrow. The waveform shows the source recording before processing.

**Open video** links a muted reference from this computer. Choose its frame rate, scrub or step to the frame you want, then choose **Start cue here**. Preview a cue or mix to hear it against the picture. The clock uses non-drop frame numbers. Frame placement uses the selected rate and the nearest 48 kHz sample. Playback follows the audio clock and corrects picture drift. Variable-frame-rate video may drift between corrections. Reopen the video after switching projects or restarting. The project stores the frame rate and cue times. The file stays on the computer.

**Volume automation** sets gain adjustments relative to the start of the cue. Set two points to make a ramp in dB. The first and last levels hold outside the ramp. Click a point to remove it.

**Replace a section** takes start and end times relative to the cue. Choose a finished take or use **Generate from brief** to create a fresh take from the cue description and project notes. The replacement starts at the beginning of that take and fades inside the selected interval. This is a crossfaded edit and the new take may have a different tempo or voice. **Restore original** removes it. Each cue holds one replacement. Peak protection or track effects can still affect the complete mix.

## Score a Voicebox script

In **Score a script**, find a local Voicebox DS project and choose **Import chapter cues**. Timed passages follow the trimmed narration clips. Untimed passages use an estimate of 150 words per minute. The import reports how many passages needed estimates. Review the suggested timings and briefs. English mood keywords guide the initial instrumentation. Longer chapters split into cues of ten minutes or less.

**Score empty music cues** asks for confirmation before generating up to eight unmuted, unassigned cues in order. A finished take stays in the library. A short take or a concurrent edit may need manual assignment. Keep the project open for the batch. Sending music back to Voicebox is a separate action.

## Mix and deliver

- **Start** places a cue in the program. **Source in** skips the beginning of the recording. Balance attenuates one side of the stereo signal. Fade applies at both ends. Cue edits leave source audio intact.
- **Mixer** adjusts music, narration, effects and master levels in dB. Increase the ducking amount to lower the music during audible narration. Zero leaves the music alone. Preview the full mix to hear the interaction. An isolated cue has no surrounding dialogue.
- Choose a master preset, then select a bus to adjust the three EQ bands, stereo-linked compression and room reverb. Effects follow the ducking envelope. Reverb ends at the last cue. **Flat** resets the track effects, ducking and peak ceiling while keeping faders in place.
- **Separate vocals** puts the vocal estimate on Voice and the remaining audio on Music. It uses the cover Python environment and checks for the Demucs model locally before offering the 335 MB download. The worker uses the CPU and retains one vocal file alongside the original take. To audition the split at its original level, leave the two tracks at equal levels with effects and ducking off. Undo restores the cue layout.
- Leave peak protection on for delivery. It lowers the entire program by a common amount if the mix or any track exceeds the selected ceiling, initially −1 dBFS. The meter reports output sample peak, gain reduction and frames above full scale before protection. A loudness target and true-peak compliance require a separate final mastering check.
- **Export soundtrack** writes the selected output as 48 kHz stereo, 24-bit PCM WAV. **Export tracks (ZIP)** includes the mix and each active track, starting at timeline zero. Import the individual tracks together in an editor. The mix is a reference. Playing it along with the tracks doubles the program.
- For Voicebox DS, open a destination Studio project in the local app. Choose an unmuted music cue in ACE, select **Find Voicebox projects**, choose the destination, then confirm **Send to Voicebox DS**. This adds one music track at the cue’s start. Voicebox handles the final narration mix. If a send is interrupted, check the destination before trying again.
- The cue sheet allows 256 cues, 10 minutes per cue and 30 minutes per combined export. Use separate projects for longer chapters. Voicebox accepts cue placements ending within two hours.

## Local and hosted songwriting

**Songwriter** starts with **LM Studio** and prefers Qwen 4. Start the local server on port 1234 and press **Refresh**. Type an idea or use **Dictate**. Choose a writer to remember it on this computer. **Use automatic selection** clears the model choice for that provider.

To use Ollama, select **Ollama** in **Provider** and start its server on port 11434. The composer remembers your local provider and queries only that server. If it goes offline, restart it and press **Refresh** or choose another provider yourself.

**Draft style and lyrics** fills blank description, lyrics, tempo, duration, key and meter fields. **Undo** removes only the suggestions that still match the draft. **Review draft and refine lyrics** opens a separate copy for section rewrites and explicit replacement. **Generate** starts the music engine after review.

Listing models never starts inference or downloads weights. On macOS, **Draft** checks memory pressure before asking LM Studio to load the writer with a 4,096-token context. LM Studio applies its own loading limits. DS releases the instance it started after the draft. To use another quantization or keep the writer in memory, load it in LM Studio and refresh. Local drafts and dictation require an idle music engine.

### Dictate locally

Choose **Dictate**, select a local Whisper model and destination, then press **Record**. Allow microphone access and speak for up to 30 seconds. Press **Stop** to append the transcription. **Cancel** discards the input. DS keeps audio in memory. Only the editable text becomes part of the project. Sending that text to a hosted writer requires a separate action.

DS looks in the Hugging Face cache for complete OpenAI Whisper snapshots from tiny through large-v3, including large-v3-turbo, with Safetensors weights. It reuses the configured SheetSage2 Python environment. To use a different environment with PyTorch, NumPy and Transformers, set `ACEMUSIC_DICTATION_PYTHON` to its absolute Python path before starting the service. Dictation uses the CPU and releases the model after each clip.

### Automation

With DS running on 127.0.0.1 port 23765, run `python3 src/tools/songwriter.py models` or `python3 src/tools/songwriter.py voices`. The `draft` command reads a JSON object with `provider`, `model` and `idea` from standard input. Copy the current `variant` when listed and set `load` to true to start an eligible LM Studio model. The `dictate` command accepts `model` and base64 `pcm` containing mono 16 kHz signed little-endian 16-bit samples. The `mcp` command exposes the same local operations over stdio.

### Hosted writers

Local is the default. OpenAI and Claude use their respective APIs and require an API key. A hosted draft sends the visible instructions, including any notes copied into the idea, and a rewrite includes the selected section. The key is cleared when submitted and excluded from saved drafts. The music engine stays local. For cover transcription, the optional SheetSage2 weights carry a noncommercial restriction.

## Maintain the fork

See [Studio verification](verification/studio/README.md) for the local proof, model checking and coverage commands.

Keep the original project as the `upstream` remote and the Double Sharp fork as `origin`. Review upstream changes to the service routes, embedded assets and desktop launcher when merging. The main DS additions are in the project and Voicebox service modules, the web project editor, and the Python soundtrack renderer. The standard ACE CLI still works.

Use the [desktop build guide](docs/desktop.md) to stage the native sidecar. Build the macOS app with `python src/tools/build_desktop.py --bundles app`. On the Mac build host, pass the signed app path and a destination on the Scratch volume to `python src/tools/package_ds_macos.py --app "<path>/ACE Music DS.app" --output-dir "<Scratch build directory>"`. The packager checks the app identity, signature and arm64 binaries, then verifies the disk image.
