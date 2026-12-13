# ACE Music DS

ACE Music DS is Double Sharp’s production fork of [ACE Music V1 Flash](https://github.com/ACE-Music/ACE-Music-V1-Flash). It keeps ACE’s music engine, CLI and session layout. A DS project uses one ACE workspace. Its draft, cue sheet and mixer live together in a separate `ds-project-<workspace>.json` beside the sessions.

## Install on an Apple silicon Mac

Open the disk image and drag **ACE Music DS** into Applications. The local build is ad hoc signed for development. It does not include the music weights. The first launch uses the existing ACE model folder, library and Python runtime location. Finish any active work and quit the original ACE Music before starting DS. Both apps share a local service address and settings.

## Score a scene or chapter

1. Open **Projects → New project**. Choose a production type. Use notes for the recurring theme, mood and instruments.
2. Choose **Add cue** for each musical entrance. Set its start and length in seconds. Describe what happens in that scene. **Compose for cue** copies the cue name, brief, project notes and target duration into the composer. Review these fields before drafting. Video, podcast and audiobook projects start with instrumental prompts.
3. In **Songwriter**, choose an available model, draft and edit the result, then apply it to the composer. For lyrics, choose a rhyme scheme and theme. The English rhyme and cadence estimates flag lines to review. A section rewrite preserves the rest of the lyrics and checks the line count.
4. Generate the audio. The progress indicators separate work on the song from audio ready to hear. The duration is a target. Check the length of the finished take.
5. Return to **Projects**, choose the cue and select a finished take or use **Use current take**. A take stays in the library when its cue is removed. Import narration and sound effects through the library, then assign each to the appropriate track.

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

DS checks LM Studio on port 1234 and Ollama on port 11434. Start the local server and load the desired model in LM Studio. Refresh the list in Songwriter. Ollama can load a selected installed model on request. DS shows the reported model size and avoids downloading another copy. A model’s disk size does not describe its full memory requirement.

Local is the default. OpenAI and Claude use their respective APIs and require an API key. A hosted draft sends the visible instructions, including any notes copied into the idea, and a rewrite includes the selected section. The key is cleared when submitted and excluded from saved drafts. The music engine stays local. For cover transcription, the optional SheetSage2 weights carry a noncommercial restriction.

## Maintain the fork

See [Studio verification](verification/studio/README.md) for the local proof, model checking and coverage commands.

Keep the original project as the `upstream` remote and the Double Sharp fork as `origin`. Review upstream changes to the service routes, embedded assets and desktop launcher when merging. The main DS additions are in the project and Voicebox service modules, the web project editor, and the Python soundtrack renderer. The standard ACE CLI still works.

Use the [desktop build guide](docs/desktop.md) to stage the native sidecar. Build the macOS app with `python src/tools/build_desktop.py --bundles app`. On the Mac build host, pass the signed app path and a destination on the Scratch volume to `python src/tools/package_ds_macos.py --app "<path>/ACE Music DS.app" --output-dir "<Scratch build directory>"`. The packager checks the app identity, signature and arm64 binaries, then verifies the disk image.
