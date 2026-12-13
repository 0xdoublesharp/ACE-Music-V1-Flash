// The microphone never reaches the speakers. Send a single bounded buffer back
// when the user stops or the 30-second Whisper window is full.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer=new Float32Array(sampleRate*30);
    this.length=0;
    this.port.onmessage=({data})=>{ if(data==="stop") this.finish(); };
  }
  finish() {
    if(!this.buffer) return;
    const audio=this.buffer.subarray(0,this.length);
    this.port.postMessage(audio,[audio.buffer]);
    this.buffer=null;
  }
  process(inputs) {
    if(!this.buffer) return false;
    const input=inputs[0]?.[0];
    if(!input) return true;
    const block=input.subarray(0,this.buffer.length-this.length);
    this.buffer.set(block,this.length);
    this.length+=block.length;
    if(this.length===this.buffer.length) this.finish();
    return !!this.buffer;
  }
}
registerProcessor("voice-capture",VoiceCapture);
