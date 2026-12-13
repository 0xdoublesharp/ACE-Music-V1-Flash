// Read only submitted frames. A hungry transport holds its exact cursor.
class StreamPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.position = 0;
    this.play = false;
    this.finished = false;
    this.state = "paused";
    this.cursor = 0;
    this.gain = 1;
    this.report = 0;
    this.seeked = false;
    this.port.onmessage = ({data}) => {
      if (data.kind === "chunk") this.chunks.push(data);
      if (data.kind === "recording") {
        this.chunks = data.chunks;
        this.cursor = 0;
      }
      if (data.kind === "play") this.play = data.value;
      if (data.kind === "seek") { this.position = data.position; this.cursor = 0; this.gain = 1; this.seeked = true; }
      if (data.kind === "end") this.finished = true;
      if (data.kind === "reset") {
        this.chunks = []; this.position = 0; this.cursor = 0; this.finished = false; this.play = false;
        this.gain = 1;
        this.seeked = false; this.report = 0;
        this.state = "paused"; this.port.postMessage({state: "paused", position: 0});
      }
    };
  }
  sample(position, channel) {
    let chunk = this.chunks[this.cursor];
    while (chunk && position >= chunk.end) chunk = this.chunks[++this.cursor];
    if (!chunk) return undefined;
    if (position < chunk.start) return undefined;
    return chunk.samples[(position - chunk.start) * 2 + channel];
  }
  process(_inputs, outputs) {
    const channels = outputs[0];
    if (!channels.length) return true;
    const frontier = this.chunks.at(-1)?.end ?? 0;
    const atEnd = this.finished && this.position >= frontier;
    let state = this.play ? "buffering" : atEnd ? "ended" : "paused";
    const stride = 48000 / sampleRate;
    if (this.play) {
      for (let i = 0; i < channels[0].length; i++) {
        const frame = Math.floor(this.position);
        const left = this.sample(frame, 0);
        if (left === undefined) {
          state = this.finished ? "ended" : "buffering";
          if (this.finished) this.play = false;
          break;
        }
        // Ramp to silence over 5 ms only when about to exhaust the live buffer.
        // If a packet arrives mid-ramp, recover gradually from the current gain.
        const limit = this.finished ? 1 : Math.max(0, (frontier - frame - 1) / 240);
        this.gain = Math.min(1, limit, this.gain + stride / 240);
        for (let c = 0; c < channels.length; c++) channels[c][i] = this.gain * this.sample(frame, Math.min(c, 1));
        this.position += stride;
        state = "playing";
      }
    }
    // Each message redraws the waveform. Idle playback has no moving cursor.
    if (state !== this.state || this.seeked || (state === "playing" && ++this.report >= 12)) {
      this.port.postMessage({state, position: this.position});
      this.state = state; this.report = 0; this.seeked = false;
    }
    return true;
  }
}
registerProcessor("ace-stream-player", StreamPlayer);
