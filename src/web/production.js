// Creative decisions stay in the project. Media operations create immutable library takes.
const round=x=>+x.toFixed(9);
const limit=(n,min,max)=>Math.max(min,Math.min(max,n));
const fxNames=["low","mid","high","compression","room"];

export function preset(name) {
  const settings={
    flat:{effects:{},duck:0,ceiling:-1},
    warm:{effects:{music:{low:1.5,mid:-1,high:1,compression:35,room:6}},duck:0,ceiling:-1},
    dialogue:{effects:{voice:{low:-2,mid:2,high:1,compression:65},music:{mid:-2}},duck:12,ceiling:-2},
    film:{effects:{music:{low:1,mid:-1.5,room:15},voice:{compression:30},sfx:{room:8}},duck:7,ceiling:-3},
  };
  return {...settings[name],protect:true};
}

export function pointAt(points=[],time,level) {
  const next=points.filter(([t])=>Math.round(t*48000)!==Math.round(time*48000));
  next.push([time,level]);
  return next.sort((a,b)=>a[0]-b[0]);
}

function direction(text) {
  if(/\b(chase|ran|danger|storm|fear|terrified|dark|nightmare|escape|terror|mystery)\b/i.test(text)) return "Tense minor-key strings, distant pulses and a rising ostinato, 94 BPM.";
  if(/\b(home|love|kiss|heart|warm|embrace|childhood|family)\b/i.test(text)) return "Tender felt piano and warm chamber strings with a recurring motif, 70 BPM.";
  if(/\b(sorrow|lost|alone|death|grief|rain|tears|goodbye)\b/i.test(text)) return "Sparse reflective piano, low cello and a descending motif, 64 BPM.";
  if(/\b(light|sunrise|hope|laugh|smile|win|joy|triumph|victory)\b/i.test(text)) return "Bright acoustic guitar and gentle brushed drums building to a major resolution, 100 BPM.";
  return "Restrained cinematic underscore, soft piano motif and evolving ambient pads, 76 BPM.";
}

// Keep contiguous chapters together. Long chapters divide evenly to fit ACE's ten-minute limit.
export function planScore(passages,makeId) {
  const groups=[];
  let cursor=0,estimated=0;
  for(const passage of passages) {
    const text=passage.text?.trim()||"",chapter=passage.chapter?.trim();
    if(!text) continue;
    const timed=Number.isFinite(passage.start)&&passage.end>passage.start;
    const start=timed?passage.start:cursor;
    const words=Math.max(text.split(/\s+/).length,(text.match(/[\u3040-\u30ff\u3400-\u9fff]/g)||[]).length/2);
    const end=timed?passage.end:start+Math.max(3,words/2.5);
    if(!timed) estimated++;
    cursor=Math.max(cursor,end);
    const last=groups.at(-1);
    if(last&&chapter===last.chapter&&start<=last.end+5&&(chapter||end-last.start<=60)) {
      last.end=Math.max(last.end,end);
      last.start=Math.min(last.start,start);
      last.text+=" "+text;
    } else groups.push({chapter,text,start,end});
  }
  const cues=[];
  for(const group of groups) {
    const length=Math.max(.08,group.end-group.start);
    const count=Math.ceil(length/600);
    if(!Number.isFinite(length)||group.start<0||group.end>86400||count+cues.length>256) throw new Error("256 cues · 24 h");
    for(let i=0;i<count;i++) {
      const name=(group.chapter||group.text.slice(0,42)).slice(0,85)+(count===1?"":" · "+(i+1));
      const duration=round(length/count);
      cues.push({id:makeId(),name,brief:direction(group.text)+" Keep space for spoken narration. No vocals.",
        song:"",start:round(group.start+i*length/count),length:duration,fade:Math.min(1,duration/4),
        track:"music",level:-14,pan:0,offset:0,muted:false});
    }
  }
  return {cues,estimated};
}

export function requestFor(cue,doc,workspace,range) {
  const length=range?range.end-range.start:cue.length;
  const description=[cue.brief,doc.notes,cue.name].filter(Boolean).join(". ");
  const caption=(range?description:"Instrumental. "+description).slice(0,3600);
  return {workspace,caption,lyrics:"",music:true,abc:false,seed:-1,streaming:true,
    duration:Math.min(600,Math.max(1,Math.ceil((length+.5)*100)/100))};
}

export function setupProduction({el,api,label,feedback,doc,current,workspace,mutate,working,arrange,takes,canPlay,
  ask,actions,loadTakes,refreshLibrary,flush}) {
  let job=null,selected=null;
  const warn=e=>feedback(e.message,true);
  function controls() {
    const cue=current(), idle=!job&&!working();
    el("separate").disabled=!idle||!canPlay(cue)||!!cue?.patch||!!cue?.part||doc().cues.length>=256;
    el("original").disabled=!idle||!cue?.patch;
    el("generate").disabled=!idle||!canPlay(cue)||!!cue?.part;
    el("apply").disabled=el("generate").disabled||!el("alt").value;
    el("score").disabled=!idle||!unscored().length;
    el("plan").disabled=!idle||!el("script").value;
    el("read-projects").disabled=!idle;
    el("spot").disabled=working()||!cue;
  }
  function alternatives() {
    const cue=current();
    const previous=el("alt").value;
    const options=[new Option(label("choose"),"")];
    for(const take of takes.values()) if(take.id!==cue?.song) options.push(new Option(take.title+" · "+take.seconds+" s",take.id));
    el("alt").replaceChildren(...options);
    if(takes.has(previous)&&previous!==cue?.song) el("alt").value=previous;
    controls();
  }
  function rack() {
    const settings=doc().mix.effects?.[el("bus").value];
    for(const key of fxNames) el(key).value=settings?.[key]??0;
    el("ceiling").value=doc().mix.ceiling??-1;
  }
  el("bus").onchange=rack;
  for(const name of ["flat","warm","dialogue","film"]) {
    el(name).onclick=()=>mutate(()=>Object.assign(doc().mix,preset(name)));
  }
  for(const name of [...fxNames,"ceiling"]) {
    const node=el(name);
    node.onchange=()=>{
      if(!node.value||!node.validity.valid) return rack();
      mutate(()=>{
        const mix=doc().mix;
        if(name==="ceiling") {
          mix.ceiling=node.valueAsNumber; mix.protect=true;
        } else {
          mix.effects??={};
          const bus=el("bus").value;
          mix.effects[bus]??={};
          mix.effects[bus][name]=node.valueAsNumber;
        }
      });
    };
  }
  function editor() {
    rack();
    const cue=current();
    if(!cue) {selected=null;return;}
    const changed=selected!==cue;
    if(changed) {
      el("point-time").value=0;
      el("point-level").value=0;
      el("alt").value="";
    }
    selected=cue;
    const patch=cue.patch;
    if(changed||patch||Number(el("out").value)>cue.length) {
      el("in").value=patch?.start??0;
      el("out").value=patch?.end??cue.length;
    }
    for(const field of ["point-time","in","out"]) el(field).max=cue.length;
    el("replacement").textContent=patch?[patch.start+" – "+patch.end+" s",takes.get(patch.song)?.title||patch.song.slice(0,8)].join(" · "):"";
    el("points").replaceChildren(...(cue.automation||[]).map(([at,level],i)=>{
      const button=document.createElement("button");
      button.textContent=+at.toFixed(4)+" s · "+(+level.toFixed(2))+" dB ×";
      button.title=label("remove");
      button.onclick=()=>mutate(()=>cue.automation.splice(i,1));
      return button;
    }));
    alternatives();
  }
  el("at-cursor").onclick=()=>{el("point-time").value=limit(round(arrange.position()-current().start),0,current().length);};
  el("point").onclick=()=>{
    const cue=current();
    for(const field of ["point-time","point-level"]) if(!el(field).value||!el(field).reportValidity()) return;
    const points=pointAt(cue.automation,+el("point-time").value,+el("point-level").value);
    if(points.length>128) return feedback("128 · "+label("automation"),true);
    mutate(()=>{cue.automation=points;});
  };
  function interval() {
    const start=el("in").valueAsNumber,end=el("out").valueAsNumber;
    if(!(start>=0&&end-start>=.0799999&&end<=current().length)) {
      feedback(label("length")+" ≥ 0.08 s · "+label("end")+" ≤ "+current().length,true);
      return;
    }
    return {start,end};
  }
  el("alt").onchange=controls;
  el("apply").onclick=()=>{
    const range=interval(),take=takes.get(el("alt").value);
    if(!range||!take) return;
    if(take.seconds+1e-7<range.end-range.start) return feedback(label("length")+" > "+take.seconds+" s",true);
    mutate(()=>{current().patch={...range,song:take.id};});
  };
  el("original").onclick=()=>mutate(()=>{delete current().patch;el("in").value=0;el("out").value=current().length;});

  function reset() {
    selected=null;
    el("script").replaceChildren();
    el("script").disabled=true;
  }
  el("script").onchange=controls;
  el("read-projects").onclick=async()=>{
    const project=doc();
    feedback(label("loading"));
    try {
      const {items}=await (await api("/api/ds/voicebox")).json();
      if(project!==doc()) return;
      el("script").replaceChildren(...items.map(p=>new Option(p.name,p.id)));
      el("script").disabled=!items.length;
      feedback(items.length?"":label("unavailable"));
      controls();
    } catch(e) {warn(e);}
  };
  el("plan").onclick=async()=>{
    const project=doc(),id=el("script").value;
    try {
      const {passages}=await (await api("/api/ds/voicebox/score?project="+encodeURIComponent(id))).json();
      if(project!==doc()||id!==el("script").value) return;
      const {cues,estimated}=planScore(passages,()=>crypto.randomUUID());
      if(!cues.length||cues.length+project.cues.length>256) return feedback(label("cues")+" · 1 – 256",true);
      const info=cues.length+" · "+label("estimated")+" "+estimated;
      if(!await ask("plan","add",null,info)||project!==doc()||job) return;
      mutate(()=>{
        project.cues.push(...cues);
        project.selected=cues[0].id;
        if(project.kind==="music") project.kind="audiobook";
      });
      feedback(info);
    } catch(e) {warn(e);}
  };

  const unscored=()=>doc().cues.filter(c=>!c.muted&&!c.song&&c.track==="music");
  const progress=text=>{el("job").textContent=text;};
  function valid(task,cue) {
    return job===task&&!task.cancel&&doc()===task.project&&doc().cues.includes(cue)&&!working();
  }
  async function run(cancelable,work) {
    if(job||working()) return;
    const task=job={project:doc(),id:workspace(),song:"",cancel:false};
    el("job").hidden=false;
    el("cancel-job").hidden=!cancelable;
    el("cancel-job").disabled=false;
    feedback();progress(label("loading"));actions();
    try {
      await flush();
      if(!task.cancel&&task.project===doc()) await work(task);
    } catch(e) {warn(e);}
    finally {
      job=null;
      el("cancel-job").hidden=el("job").hidden=true;
      actions();
    }
  }
  async function stop(task) {
    task.cancel=true;
    el("cancel-job").disabled=true;
    if(task.song) await api("/api/sessions/"+task.song+"/stop",{});
  }
  el("cancel-job").onclick=()=>{if(job) stop(job).catch(warn);};
  async function generate(cues,range) {
    const total=cues.reduce((acc,c)=>acc+(range?range.end-range.start:c.length),0);
    const project=doc();
    if(!await ask(range?"regenerate":"autoScore","create",null,cues.length+" · "+(+total.toFixed(2))+" s")||doc()!==project) return;
    await run(true,async task=>{
      for(const [i,cue] of cues.entries()) {
        if(!valid(task,cue)) break;
        const snapshot=JSON.stringify(cue);
        const payload=requestFor(cue,project,task.id,range);
        const prefix=(i+1)+" / "+cues.length+" · "+cue.name+" · ";
        progress(prefix+label("loading"));
        const {id}=await (await api("/api/sessions",payload)).json();
        task.song=id;
        refreshLibrary();
        if(task.cancel) {await stop(task);return;}
        // Leaving the project ends the queue. The submitted song stays in its library.
        while(!task.cancel&&task.project===doc()) {
          const result=await (await api("/api/ds/take?"+new URLSearchParams({workspace:task.id,song:id}))).json();
          const length=result.samples/48000;
          progress(prefix+result.status+" · "+length.toFixed(1)+" / "+payload.duration+" s");
          if(result.status==="complete") {
            task.song="";
            if(!valid(task,cue)||snapshot!==JSON.stringify(cue)) return feedback(label("draftChanged"),true);
            const target=range?range.end-range.start:cue.length;
            if(result.samples<Math.round(target*48000)) return feedback(label("length")+" > "+length.toFixed(3)+" s",true);
            mutate(()=>{
              takes.set(id,{id,title:result.title||cue.name,seconds:length});
              if(range) cue.patch={song:id,...range};
              else cue.song=id;
            });
            await flush();
            break;
          }
          if(!["queued","running","paused","stopping"].includes(result.status)) throw new Error(result.status);
          await new Promise(resolve=>setTimeout(resolve,2000));
        }
      }
    });
    refreshLibrary();
    if(project===doc()) await loadTakes();
  }
  el("generate").onclick=()=>{const range=interval();if(range) return generate([current()],range).catch(warn);};
  el("score").onclick=()=>generate(unscored().slice(0,8)).catch(warn);
  el("separate").onclick=()=>run(false,async task=>{
    const cue=current(),song=cue.song;
    const path="/api/ds/separate?"+new URLSearchParams({workspace:task.id,song});
    progress(label("separate")+" · Demucs");
    const timer=setInterval(async()=>{
      try {
        const result=await (await api(path)).json();
        if(job===task&&result.progress) progress(label("separate")+" · "+Math.floor(result.progress*100)+"%");
      } catch { /* The POST owns errors. */ }
    },2500);
    try {
      let result=await (await api(path,{})).json();
      if(result.install) {
        if(!await ask("separate","download",null,"Demucs · 335 MB")) return;
        result=await (await api(path,{install:true})).json();
      }
      if(!result.ready||!valid(task,cue)||cue.song!==song||cue.patch||cue.part||doc().cues.length>=256) return;
      mutate(()=>{
        const vocals={...cue,id:crypto.randomUUID(),track:"voice",part:"vocals",name:(cue.name+" · "+label("voice")).slice(0,100),
          automation:cue.automation?.map(p=>[...p])};
        cue.track="music";
        cue.part="instrumental";
        doc().cues.push(vocals);
      });
    } finally {clearInterval(timer);}
  });
  return {actions:controls,editor,reset,alternatives};
}
