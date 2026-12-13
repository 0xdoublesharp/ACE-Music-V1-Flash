// The source runs at the device's native rate. Average each input interval
// into mono 16 kHz samples and serialize explicitly as little-endian PCM.
export function pcm16(samples,rate) {
  const ratio=rate/16000, frames=Math.min(480000,Math.floor(samples.length/ratio));
  const out=new DataView(new ArrayBuffer(frames*2));
  for(let i=0;i<frames;i++) {
    const from=Math.floor(i*ratio),to=Math.max(from+1,Math.floor((i+1)*ratio));
    let sum=0;
    for(let j=from;j<to;j++) sum+=samples[j];
    out.setInt16(i*2,Math.max(-32768,Math.min(32767,Math.round(32768*sum/(to-from)))),true);
  }
  return out.buffer;
}

export function insertTranscript(field,previous,text,lines=false) {
  if(field.value!==previous || !text.trim()) return false;
  const value=previous+(previous&&!/\s$/.test(previous)?(lines?"\n":" "):"")+text.trim();
  if(field.maxLength>=0 && value.length>field.maxLength) return false;
  field.value=value;
  field.dispatchEvent(new Event("input",{bubbles:true}));
  field.focus();
  return true;
}

export async function recordVoice(signal,ready,devices=navigator.mediaDevices,Context=AudioContext) {
  const context=new Context();
  let mic,node;
  try {
    // Begin both requests synchronously within the Record gesture.
    const resume=Promise.resolve(context.resume()).catch(()=>false);
    mic=await devices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
    signal.throwIfAborted();
    if(await resume===false) throw new Error("Audio context unavailable");
    await context.audioWorklet.addModule("/mic-worklet.js");
    signal.throwIfAborted();
    node=new AudioWorkletNode(context,"voice-capture",{channelCount:1,channelCountMode:"explicit"});
    const source=context.createMediaStreamSource(mic);
    const samples=await new Promise((resolve,reject)=>{
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
      node.onprocessorerror=()=>reject(new Error("AudioWorklet"));
      node.port.onmessage=({data})=>resolve(data);
      for(const track of mic.getTracks()) track.onended=()=>reject(new Error("Microphone disconnected"));
      source.connect(node).connect(context.destination);
      ready(()=>node.port.postMessage("stop"));
    });
    return pcm16(samples,context.sampleRate);
  } finally {
    mic?.getTracks().forEach(track=>track.stop());
    node?.disconnect();
    await context.close();
  }
}

export function setupDictation({$,api,ds,t,store,stored,project}) {
  const toggle=$("voice-toggle"),box=$("voice-settings"),selector=$("voice-model");
  const target=$("voice-target"),record=$("voice-record"),cancel=$("voice-cancel"),note=$("voice-note");
  let active,stop,timer,deadline,revision=0;
  if(!["localhost","127.0.0.1","[::1]"].includes(location.hostname)) {
    toggle.hidden=true;
    return;
  }
  function status(text,failed=false) {
    note.dataset.error=String(failed);
    note.textContent=text;
  }
  function update() {
    selector.disabled=target.disabled=!!active;
    cancel.hidden=!active;
    record.disabled=!selector.value || (!!active && !stop);
    record.setAttribute("aria-pressed",String(!!stop));
    record.textContent=stop?t("compose.stop"):ds("record");
  }
  function reset() {
    active?.abort();
    active=stop=null;
    clearInterval(timer);
    clearTimeout(deadline);
    status("");
    update();
  }
  function close() {
    ++revision;
    reset();
    box.hidden=true;
    toggle.setAttribute("aria-expanded","false");
  }
  toggle.onclick=async()=>{
    if(!box.hidden) { close(); return; }
    const ticket=++revision;
    box.hidden=false;
    toggle.setAttribute("aria-expanded","true");
    selector.replaceChildren();
    status(t("writer.scanning"));
    update();
    try {
      const {runtime,models}=await (await api("/api/songwriter/voices")).json();
      if(ticket!==revision) return;
      if(!runtime || !models.length) { status(ds("voiceMissing"),true); return; }
      const preferred=stored("voice-model");
      if(preferred && !models.includes(preferred)) selector.add(new Option(ds("speechModel"),""));
      for(const id of models) selector.add(new Option(id,id));
      if(models.includes(preferred)) selector.value=preferred;
      status(ds("voiceLimit"));
      update();
    } catch(e) { if(ticket===revision) status(e.message,true); }
  };
  selector.onchange=()=>{store("voice-model",selector.value); update();};
  cancel.onclick=reset;
  $("songwriter").addEventListener("writerreset",close);
  $("songwriter").addEventListener("toggle",()=>{if(!$("songwriter").open) close();});
  document.addEventListener("visibilitychange",()=>{ if(document.hidden && active) close(); });
  window.addEventListener("pagehide",close);
  record.onclick=async()=>{
    if(stop) { stop(); return; }
    if(active || !selector.value) return;
    if(!navigator.mediaDevices?.getUserMedia || !window.AudioContext) { status(ds("micDenied"),true); return; }
    const name=target.value;
    const field=["idea","theme"].includes(name)?$("writer-"+name):$("form").elements[name];
    const before=field.value,id=project(),model=selector.value;
    const task=active=new AbortController();
    update();
    status(ds("micAccess"));
    let capturing=true;
    try {
      const pcm=await recordVoice(task.signal,finish=>{
        stop=()=>{
          clearTimeout(deadline);
          deadline=setTimeout(()=>{ reset(); status(ds("micDenied"),true); },2000);
          finish();
        };
        update();
        const start=Date.now();
        const tick=()=>status("● "+Math.min(30,Math.floor((Date.now()-start)/1000))+" / 30 s");
        tick();
        timer=setInterval(tick,500);
        deadline=setTimeout(stop,30000);
      });
      if(task!==active || project()!==id) return;
      capturing=false;
      clearInterval(timer);
      clearTimeout(deadline);
      stop=null;
      update();
      status(ds("transcribing")+" · "+model);
      const response=await api("/api/songwriter/dictate?model="+encodeURIComponent(model),pcm,task.signal);
      const {text}=await response.json();
      if(task!==active || project()!==id) return;
      if(name==="theme") $("writer-options").open=true;
      const inserted=insertTranscript(field,before,text,name==="lyrics");
      status(inserted?"":ds("draftChanged")+" "+text,!inserted);
    } catch(e) {
      if(task===active) status(capturing?ds("micDenied"):e.message,true);
    } finally {
      if(task===active) {
        clearInterval(timer);
        clearTimeout(deadline);
        active=stop=null;
        update();
      }
    }
  };
}
