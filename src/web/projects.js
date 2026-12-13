// DS project sidecars. A project's song membership is still its ACE workspace.
const formFields=["caption","lyrics","bpm","duration","seed","output","timesignature","keyscale"];
const writerFields=["idea","theme","rhyme","mode","style","lyrics"].map(id=>"writer-"+id);
const buses=["music","voice","sfx"];
const mixFields=[...buses,"master","duck"];
const cueDefaults={track:"music",offset:0,pan:0,muted:false};
export const cueFields=["start","length","fade","level","offset","pan"];
export const selectedCue=project=>project.cues.find(cue=>cue.id===project.selected);
export function newCue(project, id, name) {
  const start=Math.max(0,...project.cues.map(c=>c.start+c.length));
  return {...cueDefaults,id,name,brief:"",song:"",start:Math.min(86400,+start.toFixed(3)),length:30,fade:1,level:project.kind==="music"?0:-12};
}

function seconds(value) { return Math.floor(value*1000+1e-7)/1000; }
const finished=status=>status==="complete"||status==="stopped";

function meter(headers,label) {
  const peak=headers?.get("X-DS-Peak-Db"), reduction=headers?.get("X-DS-Reduction-Db"), clipped=headers?.get("X-DS-Clipped");
  const parts=[];
  if(peak==="silent") parts.push(label("silence"));
  else if(peak && Number.isFinite(+peak)) parts.push(label("peak")+" "+(+peak).toFixed(1)+" dBFS");
  if(reduction && Number.isFinite(+reduction)) parts.push(label("reduction")+" "+(+reduction).toFixed(1)+" dB");
  if(clipped && Number.isFinite(+clipped)) parts.push(label("overload")+" "+Number(clipped));
  return parts.join(" · ");
}

// Only one write can be in flight. An edit during that write gets the new revision.
// On a conflict keep the current document available to copy, never force a write.
export function journal(doc,write,status) {
  let changed=0,saved=0,flight,timer;
  async function flush() {
    clearTimeout(timer);
    if(flight) return flight;
    if(changed===saved) return;
    flight=(async()=>{
      while(saved!==changed) {
        const current=changed;
        const response=await write(JSON.parse(JSON.stringify(doc)));
        doc.revision=response.revision;
        saved=current;
      }
      status("saved");
    })().catch(e=>{status("saveFailed",e);throw e;}).finally(()=>{flight=null;});
    return flight;
  }
  return {flush,dirty:()=>changed!==saved,change(){
    changed++;
    status("saving");
    clearTimeout(timer);
    timer=setTimeout(()=>flush().catch(()=>{}),400);
  }};
}

export function setupProjects({$,api,label,active,library,workspaceName,changeWorkspace,createProject,compose,refreshWriter,stopAudio,setupArrange,setupProduction,refreshLibrary}) {
  const el=id=>$("ds-"+id), modal=el("project"), form=$("form").elements;
  const endpoint=(id,action="project")=>"/api/ds/"+action+"?workspace="+encodeURIComponent(id);
  const currentFields=()=>Object.fromEntries([...formFields.map(k=>[k,form.namedItem(k).value]),...writerFields.map(k=>[k,$(k).value])]);
  const defaults=currentFields();
  const time=seconds=>[Math.floor(seconds/60),Math.floor(seconds%60)].map(v=>String(v).padStart(2,"0")).join(":");
  let id,doc,log,preview,loading=0,working=false,historyField,takeRequest=0,takeOffset=0,previewRequest=0;
  const takes=new Map(), invalid=new Set(), undo=[], redo=[];
  const current=()=>doc&&selectedCue(doc);
  const feedback=(text="",bad=false)=>{
    el("feedback").textContent=text;
    el("feedback").dataset.error=String(bad);
  };
  const warn=error=>feedback(error.message,true);
  function mutate(change) {
    if(working||!doc) return;
    remember();
    change();
    log.change();
    showMix();editor();
  }
  const hooks={el,api,label,feedback,doc:()=>doc,current,workspace:()=>id,working:()=>working,mutate,takes,rows,ask};
  const arrange=setupArrange?.(hooks);
  const production=setupProduction?.({...hooks,arrange,loadTakes,refreshLibrary,canPlay,actions,flush:()=>log.flush()});
  function status(key,error) {
    for(const node of [el("saved"),el("state")]) {
      node.textContent=label(key);
      node.dataset.error=String(!!error);
    }
    el("retry").hidden=el("copy").hidden=!error;
    if(error) warn(error);
    else {el("recovery").hidden=true;el("recovery").value="";}
  }
  function clearPreview() {
    previewRequest++;
    arrange?.preview();
    if(!preview) return;
    el("audio").pause();
    el("audio").removeAttribute("src");
    el("audio").hidden=true;
    el("audition").hidden=true;
    el("meter").textContent="";
    URL.revokeObjectURL(preview);
    preview=null;
  }
  // The composer has native undo. Never roll back its draft, provider settings or revision.
  function snapshot() {
    return {fps:doc.fps,...JSON.parse(JSON.stringify({mix:doc.mix,kind:doc.kind,notes:doc.notes,selected:doc.selected,cues:doc.cues}))};
  }
  function historyButtons() {
    el("undo").disabled=working||!undo.length;
    el("redo").disabled=working||!redo.length;
  }
  function remember(field) {
    if(!field||field!==historyField) {
      if(undo.length>=40) undo.shift();
      undo.push(snapshot());
      redo.length=0;
      historyButtons();
    }
    historyField=field;
  }
  function showMix() {
    el("kind").value=doc.kind;
    el("notes").value=doc.notes;
    for(const name of mixFields) el(name).value=el(name+"-range").value=doc.mix[name];
    el("protect").checked=doc.mix.protect;
  }
  function restore(from,to) {
    if(working||!from.length) return;
    to.push(snapshot());
    Object.assign(doc,from.pop());
    showMix();editor();log.change();
  }
  el("undo").onclick=()=>restore(undo,redo);
  el("redo").onclick=()=>restore(redo,undo);
  function canPlay(cue) {
    if(!cue?.song||invalid.has(cue.song)) return false;
    if(cue.patch&&invalid.has(cue.patch.song)) return false;
    const take=takes.get(cue.song);
    return !take||cue.offset+cue.length<=take.seconds+1e-7;
  }
  function actions() {
    const cue=current(), usable=canPlay(cue), stem=el("stem").value;
    const take=currentTake();
    el("use").disabled=working||!take;
    el("use").title=take?.title||label("unassigned");
    const audible=doc.cues.filter(c=>!c.muted);
    // Stems share the full mix's timing, narration envelope and output gain.
    const limit=audible.some(c=>c.start+c.length>1800+1e-7)?label("timeline")+" > 30 min":
      audible.reduce((total,c)=>total+c.length,0)>7200+1e-7?"Σ "+label("length")+" > 7200":"";
    const ready=!limit&&audible.length>0&&audible.every(canPlay);
    el("bundle").title=el("preview-mix").title=el("export").title=limit;
    el("bundle").disabled=working||!ready;
    el("preview-mix").disabled=el("export").disabled=working||!ready||(!!stem&&!audible.some(c=>c.track===stem));
    el("stem").disabled=working;
    el("play").disabled=el("download").disabled=working||!usable;
    const tooLate=cue&&cue.start+cue.length>7200+1e-7;
    el("send").disabled=working||!usable||cue.muted||cue.track!=="music"||tooLate||!el("target").value;
    el("connect").disabled=working||cue?.track!=="music";
    el("connect").title=cue?.track!=="music"?label("musicOnly"):"";
    el("send").title=tooLate?"Voicebox DS > 120 min":el("connect").title;
    production?.actions();
    historyButtons();
  }
  function updateLabels() {
    document.querySelectorAll("[data-ds]").forEach(node=>node.textContent=label(node.dataset.ds));
    document.title="ACE Music DS";
    if(!doc) return;
    const options=library().workspaces;
    el("switch").replaceChildren(...options.map(w=>new Option(workspaceName(w),w.id)));
    el("switch").value=id;
    const item=options.find(w=>w.id===id);
    el("name").textContent=item?workspaceName(item):"";
    rows();showTakes();
  }
  function rows() {
    const list=el("list"), timeline=el("timeline");
    list.replaceChildren();
    timeline.replaceChildren();
    timeline.hidden=!doc.cues.length;
    el("add").disabled=doc.cues.length>=256;
    const until=Math.max(1,...doc.cues.map(c=>c.start+c.length));
    const end=arrange?.range(until)??until;
    const lanes=new Map();
    for(const track of buses) {
      const name=document.createElement("span"), strip=document.createElement("div");
      name.textContent=label(track);
      name.dataset.track=strip.dataset.track=track;
      timeline.append(name,strip);
      lanes.set(track,{strip,ends:[]});
    }
    for(const cue of [...doc.cues].sort((a,b)=>a.start-b.start)) {
      const row=document.createElement("button"), segment=document.createElement("button");
      const title=document.createElement("strong"), detail=document.createElement("span");
      title.textContent=cue.name||label("cue");
      detail.textContent=label(cue.track)+" · "+time(cue.start)+" · "+cue.length+" s"+(cue.muted?" · "+label("mute"):cue.song?"  ♫":"");
      row.append(title,detail);
      const {strip,ends}=lanes.get(cue.track);
      // Stack overlapping cues on a bus so all remain keyboard and pointer accessible.
      let layer=ends.findIndex(until=>until<=cue.start+1e-7);
      if(layer<0) layer=ends.length;
      ends[layer]=cue.start+cue.length;
      strip.style.height=(32*ends.length)+"px";
      segment.style.top=(2+32*layer)+"px";
      segment.textContent=title.textContent;
      segment.dataset.muted=row.dataset.muted=String(cue.muted);
      segment.style.left=100*cue.start/end+"%";
      segment.style.width=100*cue.length/end+"%";
      for(const button of [row,segment]) {
        button.title=title.textContent+" · "+detail.textContent;
        button.setAttribute("aria-current",String(doc.selected===cue.id));
        button.onclick=event=>{
          if(working||doc.selected===cue.id) return;
          doc.selected=cue.id;
          log.change();
          editor();
          if(event?.detail===0) (button===row?list:timeline).querySelector('[aria-current=true]')?.focus();
        };
      }
      segment.setAttribute("aria-label",row.title);
      arrange?.decorate(segment,cue,strip);
      list.append(row);
      strip.append(segment);
    }
    actions();
  }
  function timingLimits(cue) {
    const duration=takes.get(cue.song)?.seconds;
    const minimum=Math.max(.08,cue.patch?.end??0);
    el("length").min=minimum;
    el("offset").max=duration?Math.min(86400,seconds(duration-minimum)):86400;
    el("length").max=duration?Math.min(600,seconds(duration-cue.offset)):600;
    el("fade").max=cue.length/2;
  }
  function showTakes() {
    const cue=current();
    if(!cue) return;
    const options=[new Option(label("noTake"),"")];
    for(const take of takes.values()) options.push(new Option(take.title+" · "+take.seconds+" s",take.id));
    if(cue.song&&!takes.has(cue.song)) options.push(new Option(label("linked")+" · "+cue.song.slice(0,8),cue.song));
    el("takes").replaceChildren(...options);
    el("takes").value=cue.song;
    el("takes").disabled=!takes.size&&!cue.song;
    timingLimits(cue);
    el("take").textContent=!cue.song?label("noTake"):!canPlay(cue)?label("unassigned"):
      takes.get(cue.song)?.title||label("linked")+" · "+cue.song.slice(0,8);
  }
  async function loadTakes(more=false) {
    const request=++takeRequest;
    el("more").disabled=true;
    if(!more) {
      takeOffset=0;
      takes.clear();invalid.clear();
      el("more").hidden=true;
      showTakes();
    }
    try {
      const params=new URLSearchParams({workspace:id,offset:takeOffset});
      const page=await (await api("/api/sessions?"+params)).json();
      if(request!==takeRequest) return;
      for(const take of page.sessions) {
        if(finished(take.status)&&take.seconds>=0.08&&(!take.workspace||take.workspace===id)) {
          takes.set(take.id,{...take,seconds:seconds(take.seconds)});
          invalid.delete(take.id);
        } else invalid.add(take.id);
      }
      takeOffset+=page.sessions.length;
      el("more").hidden=!page.sessions.length||!(page.more??(takeOffset<page.total));
      production?.alternatives();
      showTakes();actions();
    } catch(e) {if(request===takeRequest) warn(e);}
    finally {if(request===takeRequest) el("more").disabled=false;}
  }
  el("more").onclick=()=>loadTakes(true);
  function trim(cue) {
    const duration=takes.get(cue.song)?.seconds;
    if(duration) {
      if(cue.offset>duration-0.08+1e-7) cue.offset=0;
      cue.length=Math.min(cue.length,seconds(duration-cue.offset));
    }
    cue.fade=Math.min(cue.fade,cue.length/2);
    arrange?.editRange(cue);
    timingLimits(cue);
  }
  function link(take) {
    const cue=current();
    if(!cue||working) return;
    remember();
    cue.song=take?.id||"";
    delete cue.patch;
    delete cue.part;
    if(take) {
      invalid.delete(take.id);
      takes.set(take.id,{...take,seconds:seconds(take.seconds)});
      trim(cue);
    }
    log.change();editor();
  }
  el("takes").onchange=()=>link(takes.get(el("takes").value));
  function currentTake() {
    const song=active();
    if(!song||song.song?.workspace!==id||!finished(song.status)||invalid.has(song.id)) return;
    return takes.get(song.id)||(song.readySeconds>=0.08?{id:song.id,title:song.song.title,seconds:song.readySeconds}:null);
  }
  function editor() {
    historyField=null;
    clearPreview();
    rows();
    const cue=current();
    el("editor").hidden=!cue;
    el("empty").hidden=!!cue;
    production?.editor();
    if(!cue) return;
    el("cue-name").value=cue.name;
    el("brief").value=cue.brief;
    el("track").value=cue.track;
    el("mute").checked=cue.muted;
    for(const key of cueFields) el(key).value=cue[key];
    showTakes();
    if(cue.song&&!takes.has(cue.song)) {
      const take=cue.song;
      api("/api/sessions/"+take).then(r=>r.json()).then(v=>{
        if(current()!==cue||cue.song!==take) return;
        if(v.song.workspace!==id||!finished(v.status)) invalid.add(take);
        else invalid.delete(take);
        el("take").textContent=canPlay(cue)?v.song.title:label("unassigned");
        actions();
      }).catch(e=>{
        if(current()!==cue||cue.song!==take) return;
        if(e.status===404) invalid.add(take);
        el("take").textContent=label("unassigned");
        actions();
      });
    }
  }
  function capture() {
    if(!doc) return;
    const next=currentFields();
    if(Object.entries(next).every(([key,value])=>(doc.draft[key]??defaults[key])===value)) return;
    doc.draft=next;
    log.change();
  }
  async function open(next) {
    const token=++loading;
    if(working) throw new Error(label("loading"));
    if(doc && next===id) return true;
    if(doc) await log.flush();
    const project=await (await api(endpoint(next))).json();
    if(token!==loading) return false;
    if(doc) await log.flush();
    if(token!==loading) return false;
    id=next; doc=project;
    arrange?.reset();
    production?.reset();
    doc.mix={music:0,voice:0,sfx:0,master:0,duck:0,protect:true,...doc.mix};
    doc.cues=doc.cues.map(cue=>({...cueDefaults,...cue}));
    undo.length=redo.length=0;
    takeRequest++;
    takes.clear();invalid.clear();
    el("stem").value="";
    log=journal(doc,async snapshot=>(await api(endpoint(next),snapshot)).json(),status);
    const saved={...defaults,...project.draft};
    for(const key of formFields) form.namedItem(key).value=saved[key];
    for(const key of writerFields) $(key).value=saved[key];
    $("writer-key").value="";
    $("writer-result").hidden=!(saved["writer-style"]||saved["writer-lyrics"]);
    refreshWriter();
    showMix();
    el("destination").hidden=true;
    el("target").replaceChildren();
    el("saved").hidden=el("open").hidden=false;
    feedback();status("saved");
    updateLabels();editor();
    if(modal.open) loadTakes();
    return true;
  }
  function ask(key,yes,initial=null,context="") {
    const dialog=el("confirm"), answer=el("answer");
    el("question").textContent=label(key)+(context?" "+context:"");
    el("yes").textContent=label(yes);
    answer.hidden=initial===null;
    answer.required=!answer.hidden;
    answer.value=initial??"";
    dialog.returnValue="";
    dialog.showModal();
    if(!answer.hidden) answer.select();
    return new Promise(resolve=>{
      dialog.onclose=()=>resolve(dialog.returnValue==="yes"?(answer.hidden?true:answer.value.trim()):false);
    });
  }
  el("confirm").querySelector("form").onsubmit=event=>{
    if(!event.submitter || event.submitter.value!=="no") el("confirm").returnValue="yes";
  };
  el("new").onclick=()=>createProject().catch(warn);
  el("switch").onchange=async()=>{
    try {await changeWorkspace(el("switch").value);}
    catch(e) {el("switch").value=id;warn(e);}
  };
  el("open").onclick=el("saved").onclick=()=>{
    updateLabels();modal.showModal();editor();
    return loadTakes();
  };
  el("close").onclick=()=>modal.close();
  modal.onclose=()=>{takeRequest++;clearPreview();log.flush().catch(()=>{});};
  el("retry").onclick=()=>{feedback();log.flush().catch(warn);};
  el("copy").onclick=async()=>{
    // WKWebView hands downloads to the native service, which cannot read a blob URL.
    const text=JSON.stringify(doc,null,2);
    const field=el("recovery");
    field.value=text;
    field.hidden=false;
    field.select();
    try { await navigator.clipboard.writeText(text); } catch { /* Leave the text selected for manual copy. */ }
  };
  el("kind").onchange=()=>{remember();doc.kind=el("kind").value;log.change();};
  el("notes").oninput=()=>{remember(el("notes"));doc.notes=el("notes").value;log.change();};
  el("notes").onblur=()=>{historyField=null;};
  for(const key of mixFields) {
    const number=el(key), slider=el(key+"-range");
    for(const field of [number,slider]) {
      field.oninput=()=>{
        if(!field.value||!field.validity.valid) return;
        remember(field);
        doc.mix[key]=field.valueAsNumber;
        (field===number?slider:number).value=field.value;
        clearPreview();log.change();
      };
      field.onchange=field.onblur=()=>{historyField=null;field.value=doc.mix[key];};
    }
  }
  el("protect").onchange=()=>{
    remember();doc.mix.protect=el("protect").checked;clearPreview();log.change();
  };
  el("track").onchange=()=>{
    remember();current().track=el("track").value;clearPreview();rows();log.change();
  };
  el("mute").onchange=()=>{
    remember();current().muted=el("mute").checked;clearPreview();rows();log.change();
  };
  el("stem").onchange=()=>{clearPreview();actions();};
  el("dismiss").onclick=clearPreview;
  el("add").onclick=el("first").onclick=()=>{
    if(doc.cues.length>=256) return;
    remember();
    const cue=newCue(doc,crypto.randomUUID(),label("cue")+" "+(doc.cues.length+1));
    doc.cues.push(cue);
    doc.selected=cue.id;
    log.change();editor();el("cue-name").select();
  };
  el("remove").onclick=async()=>{
    const cue=current();
    if(!await ask("confirmCue","remove")||cue!==current()) return;
    remember();
    doc.cues=doc.cues.filter(item=>item!==cue);
    doc.selected=doc.cues[0]?.id||"";
    log.change();editor();
  };
  for(const key of [...cueFields,"cue-name","brief"]) {
    const field=el(key);
    field.oninput=()=>{
      const cue=current();
      if(cueFields.includes(key)&&(!field.value||!field.validity.valid)) return;
      remember(field);
      if(cueFields.includes(key)) {
        cue[key]=field.valueAsNumber;
        if(key==="length"||key==="offset") {
          trim(cue);
          if(key==="offset") el("length").value=cue.length;
          el("fade").value=cue.fade;
          production?.editor();
        }
      } else cue[key==="cue-name"?"name":key]=field.value;
      clearPreview();rows();log.change();
    };
    field.onblur=()=>{historyField=null;if(cueFields.includes(key)&&current()) field.value=current()[key];};
  }
  el("use").onclick=()=>{
    const take=currentTake();
    if(!take) return feedback(label("unassigned"),true);
    link(take);
  };
  el("compose").onclick=()=>{
    const cue=current();
    compose(cue,doc);
    capture();modal.close();
  };
  el("target").onchange=actions;
  el("connect").onclick=async()=>{
    const source=doc;
    feedback(label("loading"));
    el("destination").hidden=true;
    try {
      const {items}=await (await api("/api/ds/voicebox")).json();
      if(source!==doc) return;
      const options=items.map(item=>{
        const option=new Option(item.name,item.id);
        option.dataset.revision=item.revision;
        return option;
      });
      el("target").replaceChildren(new Option(label("choose"),""),...options);
      el("target").onchange();
      el("destination").hidden=false;
      feedback(items.length?"":label("unavailable"));
    } catch(e) {if(source===doc) feedback(label("unavailable")+" "+e.message,true);}
  };
  async function render(action) {
    if(working||el(action).disabled) return;
    const mix=action==="preview-mix"||action==="export";
    const cue=current(), target=action==="send"&&el("target").selectedOptions[0];
    if(action==="send" && (!target?.value||!await ask("confirmSend","send",null,target.textContent+" · "+time(cue.start)))) return;
    if(working||el(action).disabled||current()!==cue) return;
    working=true;
    actions();
    const audition=action==="play"||action==="preview-mix";
    if(audition) clearPreview();
    const ticket=previewRequest;
    const canceled=()=>!modal.open||ticket!==previewRequest;
    el("project").querySelector(".ds-layout").inert=true;
    feedback(label("loading"));
    try {
      await log.flush();
      const data={revision:doc.revision};
      if(action!=="bundle") data.cue=mix?"":cue.id;
      if(mix) data.stem=el("stem").value;
      if(action==="send") {
        Object.assign(data,{project_id:target.value,voicebox_revision:Number(target.dataset.revision),operation_id:crypto.randomUUID()});
        const result=await (await api(endpoint(id,"send"),data)).json();
        target.dataset.revision=result.revision;
        feedback(label("sent")+" · "+target.textContent+" · "+time(cue.start));
      } else if(audition) {
        if(canceled()) return feedback();
        const response=await api(endpoint(id,"render"),data);
        if(canceled()) {
          await response.body?.cancel();
          return feedback();
        }
        const blob=await response.blob();
        feedback();
        if(canceled()) return;
        stopAudio();
        preview=URL.createObjectURL(blob);
        el("audio").src=preview;
        arrange?.preview(mix?0:cue.start);
        el("audition").hidden=el("audio").hidden=false;
        el("meter").textContent=meter(response.headers,label);
        el("meter").dataset.alert=String(+response.headers?.get("X-DS-Clipped")>0);
        await el("audio").play().catch(()=>{});
      } else {
        const link=document.createElement("a");
        const bundle=action==="bundle";
        link.href=endpoint(id,bundle?"tracks.zip":"soundtrack.wav")+"&"+new URLSearchParams(data);
        link.download=(data.cue?cue.name:el("name").textContent+(data.stem?"-"+data.stem:""))+(bundle?".zip":".wav");
        link.click();
        feedback();
      }
    } catch(e) {warn(e);}
    finally {working=false;el("project").querySelector(".ds-layout").inert=false;actions();}
  }
  for(const action of ["play","preview-mix","send","export","download","bundle"]) el(action).onclick=()=>render(action);
  for(const type of ["input","change"]) {
    $("form").addEventListener(type,capture);
    $("songwriter").addEventListener(type,capture);
  }
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden && log?.dirty()) log.flush().catch(()=>{});
  });
  window.addEventListener("beforeunload",event=>{
    if(log?.dirty()) {log.flush().catch(()=>{});event.preventDefault();event.returnValue="";}
  });
  return {open,ask,capture,updateLabels,flush:()=>log?.flush(),currentId:()=>id};
}
