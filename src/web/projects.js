// DS project sidecars. A project's song membership is still its ACE workspace.
const formFields=["caption","lyrics","bpm","duration","seed","output","timesignature","keyscale"];
const writerFields=["idea","theme","rhyme","mode","style","lyrics"].map(id=>"writer-"+id);
export const cueFields=["start","length","fade","level"];
export const selectedCue=project=>project.cues.find(cue=>cue.id===project.selected);
export function newCue(project, id, name) {
  const start=Math.max(0,...project.cues.map(c=>c.start+c.length));
  return {id,name,brief:"",song:"",start:Math.min(86400,+start.toFixed(3)),length:30,fade:1,level:project.kind==="music"?0:-12};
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

export function setupProjects({$,api,label,active,library,workspaceName,changeWorkspace,createProject,compose,refreshWriter,stopAudio}) {
  const el=id=>$("ds-"+id), modal=el("project"), form=$("form").elements;
  const endpoint=(id,action="project")=>"/api/ds/"+action+"?workspace="+encodeURIComponent(id);
  const currentFields=()=>Object.fromEntries([...formFields.map(k=>[k,form.namedItem(k).value]),...writerFields.map(k=>[k,$(k).value])]);
  const defaults=currentFields();
  const time=seconds=>[Math.floor(seconds/60),Math.floor(seconds%60)].map(v=>String(v).padStart(2,"0")).join(":");
  let id,doc,log,preview,loading=0,working=false;
  const current=()=>doc&&selectedCue(doc);
  const feedback=(text="",bad=false)=>{
    el("feedback").textContent=text;
    el("feedback").dataset.error=String(bad);
  };
  const warn=error=>feedback(error.message,true);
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
    if(!preview) return;
    el("audio").pause();
    el("audio").removeAttribute("src");
    el("audio").hidden=true;
    URL.revokeObjectURL(preview);
    preview=null;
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
    rows();
  }
  function rows() {
    const list=el("list"), timeline=el("timeline");
    list.replaceChildren();
    timeline.replaceChildren();
    timeline.hidden=!doc.cues.length;
    el("add").disabled=doc.cues.length>=256;
    const end=Math.max(1,...doc.cues.map(c=>c.start+c.length));
    for(const cue of [...doc.cues].sort((a,b)=>a.start-b.start)) {
      const row=document.createElement("button"), segment=document.createElement("button");
      const title=document.createElement("strong"), detail=document.createElement("span");
      title.textContent=cue.name||label("cue");
      detail.textContent=time(cue.start)+" · "+cue.length+" s"+(cue.song?"  ♫":"");
      row.append(title,detail);
      segment.style.left=100*cue.start/end+"%";
      segment.style.width=100*cue.length/end+"%";
      for(const button of [row,segment]) {
        button.title=title.textContent+" · "+detail.textContent;
        button.setAttribute("aria-current",String(doc.selected===cue.id));
        button.onclick=()=>{
          if(working) return;
          doc.selected=cue.id;
          log.change();
          editor();
        };
      }
      segment.setAttribute("aria-label",row.title);
      list.append(row);
      timeline.append(segment);
    }
    el("export").disabled=working || !doc.cues.length || doc.cues.some(c=>!c.song);
  }
  function editor() {
    clearPreview();
    rows();
    const cue=current();
    el("editor").hidden=!cue;
    el("empty").hidden=!!cue;
    if(!cue) return;
    el("cue-name").value=cue.name;
    el("brief").value=cue.brief;
    for(const key of cueFields) el(key).value=cue[key];
    el("fade").max=cue.length/2;
    const song=active();
    el("use").disabled=!song || song.song?.workspace!==id || !["complete","stopped"].includes(song.status);
    el("use").title=el("use").disabled?label("unassigned"):song.song.title;
    el("take").textContent=cue.song?label("linked")+" · "+cue.song.slice(0,8):label("noTake");
    if(cue.song) {
      const take=cue.song;
      api("/api/sessions/"+take).then(r=>r.json()).then(v=>{
        if(current()===cue && cue.song===take) el("take").textContent=v.song.workspace===id?v.song.title:label("unassigned");
      }).catch(()=>{if(current()===cue && cue.song===take) el("take").textContent=label("unassigned");});
    }
    el("play").disabled=el("download").disabled=!cue.song;
    el("send").disabled=!cue.song||!el("target").value;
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
    log=journal(doc,async snapshot=>(await api(endpoint(next),snapshot)).json(),status);
    const saved={...defaults,...project.draft};
    for(const key of formFields) form.namedItem(key).value=saved[key];
    for(const key of writerFields) $(key).value=saved[key];
    $("writer-key").value="";
    $("writer-result").hidden=!(saved["writer-style"]||saved["writer-lyrics"]);
    refreshWriter();
    el("kind").value=doc.kind;
    el("notes").value=doc.notes;
    el("destination").hidden=true;
    el("target").replaceChildren();
    el("saved").hidden=el("open").hidden=false;
    feedback();status("saved");
    updateLabels();editor();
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
    updateLabels();editor();modal.showModal();
  };
  el("close").onclick=()=>modal.close();
  modal.onclose=()=>{clearPreview();log.flush().catch(()=>{});};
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
  el("kind").onchange=()=>{doc.kind=el("kind").value;log.change();};
  el("notes").oninput=()=>{doc.notes=el("notes").value;log.change();};
  el("add").onclick=el("first").onclick=()=>{
    if(doc.cues.length>=256) return;
    const cue=newCue(doc,crypto.randomUUID(),label("cue")+" "+(doc.cues.length+1));
    doc.cues.push(cue);
    doc.selected=cue.id;
    log.change();editor();el("cue-name").select();
  };
  el("remove").onclick=async()=>{
    const cue=current();
    if(!await ask("confirmCue","remove")||cue!==current()) return;
    doc.cues=doc.cues.filter(item=>item!==cue);
    doc.selected=doc.cues[0]?.id||"";
    log.change();editor();
  };
  for(const key of [...cueFields,"cue-name","brief"]) {
    const field=el(key);
    field.oninput=()=>{
      const cue=current();
      if(cueFields.includes(key)) {
        if(!field.value || !field.validity.valid) return;
        cue[key]=field.valueAsNumber;
        if(key==="length") {
          el("fade").max=cue.length/2;
          cue.fade=Math.min(cue.fade,cue.length/2);
          el("fade").value=cue.fade;
        }
      } else cue[key==="cue-name"?"name":key]=field.value;
      clearPreview();rows();log.change();
    };
    if(cueFields.includes(key)) field.onblur=()=>{field.value=current()[key];};
  }
  el("use").onclick=()=>{
    const song=active();
    if(!song || song.song?.workspace!==id || !["complete","stopped"].includes(song.status)) return feedback(label("unassigned"),true);
    const cue=current();
    cue.song=song.id;
    const duration=Math.floor(song.readySeconds*1000)/1000;
    if(duration>=0.08 && duration<cue.length) {
      cue.length=duration;
      cue.fade=Math.min(cue.fade,duration/2);
    }
    log.change();editor();
  };
  el("compose").onclick=()=>{
    const cue=current();
    compose(cue,doc);
    capture();modal.close();
  };
  el("target").onchange=()=>{el("send").disabled=!current()?.song||!el("target").value;};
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
    if(working) return;
    const cue=current(), target=el("target").selectedOptions[0];
    if(action==="send" && (!target?.value||!await ask("confirmSend","send",null,target.textContent+" · "+time(cue.start)))) return;
    working=true;
    el("project").querySelector(".ds-layout").inert=true;
    feedback(label("loading"));
    try {
      await log.flush();
      const data={revision:doc.revision,cue:action==="export"?"":cue.id};
      if(action==="send") {
        Object.assign(data,{project_id:target.value,voicebox_revision:Number(target.dataset.revision),operation_id:crypto.randomUUID()});
        const result=await (await api(endpoint(id,"send"),data)).json();
        target.dataset.revision=result.revision;
        feedback(label("sent")+" · "+target.textContent+" · "+time(cue.start));
      } else if(action==="play") {
        clearPreview();
        const blob=await (await api(endpoint(id,"render"),data)).blob();
        if(!modal.open) return;
        stopAudio();
        preview=URL.createObjectURL(blob);
        el("audio").src=preview;
        el("audio").hidden=false;
        feedback();
        await el("audio").play().catch(()=>{});
      } else {
        const link=document.createElement("a");
        link.href=endpoint(id,"soundtrack.wav")+"&"+new URLSearchParams(data);
        link.download=(data.cue?cue.name:el("name").textContent)+".wav";
        link.click();
        feedback();
      }
    } catch(e) {warn(e);}
    finally {working=false;el("project").querySelector(".ds-layout").inert=false;rows();}
  }
  for(const action of ["play","send","export","download"]) el(action).onclick=()=>render(action);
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
