// Project times are seconds. Quantize on the rational frame grid only at edit boundaries.
export function frameRate(value="24") {
  const [n,d=1]=value.split("/").map(Number);
  return n/d;
}
export function stamp(time,fps) {
  // Non-drop timecode, including for NTSC rates.
  const n=Math.round(time*fps), base=Math.round(fps), whole=Math.floor(n/base);
  return [Math.floor(whole/3600),Math.floor(whole/60)%60,whole%60,n%base]
    .map(v=>String(v).padStart(2,"0")).join(":");
}
const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x));
const clean=x=>+x.toFixed(9);
export function arrange(cue,edge,time,duration=Infinity,fps=0) {
  const at=fps?Math.round(time*fps)/fps:Math.round(time*1000)/1000;
  const next={...cue};
  if(edge==="left") {
    const shift=clamp(at-cue.start,Math.max(-cue.offset,-cue.start,cue.length-600),Math.min(cue.length-.08,cue.patch?.start??Infinity));
    next.start=clean(cue.start+shift);
    next.offset=clean(cue.offset+shift);
    next.length=clean(cue.length-shift);
    editRange(next,shift);
  } else if(edge==="right") {
    next.length=clean(clamp(at-cue.start,Math.max(.08,cue.patch?.end??0),Math.min(600,duration-cue.offset)));
    editRange(next);
  } else next.start=clean(clamp(at,0,86400));
  return next;
}
export function editRange(cue,shift=0) {
  cue.fade=Math.min(cue.fade,cue.length/2);
  if(cue.automation?.length) {
    const points=cue.automation.map(([s,db])=>[clean(s-shift),db]);
    // Trimming through an automation ramp retains its level at the new boundary.
    const value=t=>{
      const i=points.findIndex(([s])=>s>=t);
      if(i<0) return points.at(-1)[1];
      if(!i) return points[0][1];
      const [a,x]=points[i-1], [b,y]=points[i];
      return clean(x+(y-x)*(t-a)/(b-a));
    };
    const kept=points.filter(([s])=>s>=0&&s<=cue.length);
    if(points[0][0]<0&&(!kept.length||Math.round(kept[0][0]*48000)>0)) kept.unshift([0,value(0)]);
    if(points.at(-1)[0]>cue.length&&(!kept.length||Math.round(kept.at(-1)[0]*48000)<Math.round(cue.length*48000))) kept.push([cue.length,value(cue.length)]);
    cue.automation=kept;
  }
  if(cue.patch) {
    const start=clean(cue.patch.start-shift),end=clean(cue.patch.end-shift);
    if(start<0||end>cue.length) delete cue.patch;
    else cue.patch={...cue.patch,start,end};
  }
}

// A peak envelope is a few KB even for a long recording. Limit simultaneous disk scans.
export function envelopes(load) {
  const cache=new Map(),waiting=[],pending=new Map();
  let busy=0;
  function pump() {
    while(busy<2&&waiting.length) {
      const {id,resolve,reject}=waiting.shift();
      busy++;
      load(id).then(data=>{
        if(cache.size>=64) cache.delete(cache.keys().next().value);
        cache.set(id,data);
        resolve(data);
      },reject).finally(()=>{pending.delete(id);busy--;pump();});
    }
  }
  return id=>{
    if(cache.has(id)) return Promise.resolve(cache.get(id));
    if(!pending.has(id)) {
      pending.set(id,new Promise((resolve,reject)=>waiting.push({id,resolve,reject})));
      pump();
    }
    return pending.get(id);
  };
}

function draw(canvas,cue,{peaks,step}) {
  if(!canvas.isConnected) return;
  const width=canvas.width=clamp(Math.ceil(canvas.clientWidth*2),24,1536);
  canvas.height=64;
  const pen=canvas.getContext("2d");
  pen.fillStyle="white";
  const x=i=>(cue.offset+i/width*cue.length)*48000/step;
  for(let i=0;i<width;i++) {
    let height=1;
    for(let j=Math.floor(x(i));j<Math.ceil(x(i+1))&&j<peaks.length;j++) height=Math.max(height,peaks[j]/255*31);
    pen.fillRect(i,32-height,1,2*height);
  }
  if(cue.automation?.length) {
    pen.strokeStyle="#ffce60"; pen.lineWidth=3; pen.beginPath();
    const y=db=>3+58*(12-db)/72;
    pen.moveTo(0,y(cue.automation[0][1]));
    for(const [time,db] of cue.automation) pen.lineTo(time/cue.length*width,y(db));
    pen.lineTo(width,y(cue.automation.at(-1)[1])); pen.stroke();
  }
}

export function setupArrange({el,doc,current,api,workspace,mutate,working,takes,label,feedback,rows}) {
  const video=el("video"),audio=el("audio"),timeline=el("timeline"),scrub=el("seek");
  let clipUrl="",origin=null,position=0,end=1,raf=0,load;
  const rate=()=>frameRate(doc()?.fps);
  const grid=()=>clipUrl||doc()?.kind==="video"?rate():0;
  function show(seconds) {
    position=seconds;
    el("clock").value=stamp(position,rate());
    scrub.value=position;
    timeline.style.setProperty("--cursor",100*position/end+"%");
  }
  function stop() {
    cancelAnimationFrame(raf);
    video.pause();
    audio.pause();
  }
  function sync() {
    cancelAnimationFrame(raf);
    if(origin!==null) {
      const t=origin+audio.currentTime;
      show(t);
      if(clipUrl&&video.readyState&&!video.seeking&&Math.abs(video.currentTime-t)>1/rate()&&video.currentTime!==Math.min(t,video.duration)) {
        video.currentTime=Math.min(t,video.duration);
      }
      if(!audio.paused) raf=requestAnimationFrame(sync);
    } else if(clipUrl) {
      show(video.currentTime);
      if(!video.paused) raf=requestAnimationFrame(sync);
    }
  }
  function seek(t) {
    stop();
    const low=origin??0,high=origin===null?end:low+(audio.duration||end);
    show(clamp(t,low,high));
    if(clipUrl&&video.readyState) video.currentTime=Math.min(position,video.duration);
    if(origin!==null) audio.currentTime=position-low;
  }
  function preview(start=null) {
    stop();
    origin=start;
    el("transport").disabled=!clipUrl&&origin===null;
    if(start!==null) seek(start);
  }
  function reset() {
    preview();
    if(clipUrl) {
      URL.revokeObjectURL(clipUrl);
      video.removeAttribute("src");
      video.hidden=true;
      clipUrl="";
    }
    el("file").value="";
    position=0;
    const id=workspace();
    load=envelopes(async song=>(await api("/api/ds/waveform?"+new URLSearchParams({workspace:id,song}))).json());
  }
  function range(until) {
    end=Math.max(until,Number.isFinite(video.duration)&&clipUrl?video.duration:0);
    scrub.max=end;
    el("fps").value=doc().fps||"24";
    el("spot").disabled=!current()||working();
    el("transport").disabled=!clipUrl&&origin===null;
    show(Math.min(position,end));
    return end;
  }
  el("picture").onclick=()=>el("file").click();
  el("file").onchange=()=>{
    const file=el("file").files[0];
    if(!file) return;
    stop();
    if(clipUrl) URL.revokeObjectURL(clipUrl);
    clipUrl=URL.createObjectURL(file);
    video.src=clipUrl;
    video.hidden=false;
    el("file").value="";
  };
  video.onloadedmetadata=()=>{rows();seek(position);};
  video.onerror=()=>{if(clipUrl) feedback(label("videoError"),true);};
  video.onplay=()=>{if(origin===null) sync();};
  audio.onplay=()=>{
    if(origin===null) return;
    sync();
    if(clipUrl&&position<video.duration) {
      video.currentTime=position;
      video.play().catch(()=>{});
    }
  };
  audio.onpause=()=>{video.pause();sync();};
  audio.onseeked=sync;
  audio.onwaiting=()=>video.pause();
  audio.onplaying=audio.onplay;
  el("transport").onclick=()=>{
    const media=origin===null?video:audio;
    if(media.paused) media.play().catch(e=>feedback(e.message,true));
    else stop();
  };
  for(const delta of [-1,1]) el(delta<0?"back":"next").onclick=()=>seek((Math.round(position*rate())+delta)/rate());
  scrub.oninput=()=>seek(+scrub.value);
  el("spot").onclick=()=>{if(current()) mutate(()=>Object.assign(current(),arrange(current(),"move",position,Infinity,rate())));};
  el("fps").onchange=()=>mutate(()=>{doc().fps=el("fps").value;});
  document.addEventListener("visibilitychange",()=>{if(document.hidden) stop();});

  function decorate(segment,cue,strip) {
    const caption=document.createElement("span");
    caption.textContent=segment.textContent;
    segment.replaceChildren(caption);
    const source=cue.song;
    let duration=takes.get(source)?.seconds;
    if(source&&el("project").open) {
      const canvas=document.createElement("canvas");
      segment.prepend(canvas);
      load(source).then(data=>{
        duration=data.samples/48000;
        draw(canvas,cue,data);
      }).catch(()=>{if(canvas.isConnected) segment.title+=" · "+label("unassigned");});
    }
    for(const edge of ["left","right"]) {
      const handle=document.createElement("i");
      handle.dataset.edge=edge;
      segment.append(handle);
    }
    segment.onpointerdown=event=>{
      if(working()||event.button!==0||!event.isPrimary) return;
      const edge=event.target.dataset.edge||"move", x=event.clientX;
      const seconds=end/strip.getBoundingClientRect().width;
      segment.setPointerCapture(event.pointerId);
      let next;
      segment.onpointermove=e=>{
        if(!next&&Math.abs(e.clientX-x)<3) return;
        const value=cue.start+(edge==="right"?cue.length:0)+(e.clientX-x)*seconds;
        next=arrange(cue,edge,value,duration,grid());
        segment.style.left=100*next.start/end+"%";
        segment.style.width=100*next.length/end+"%";
        caption.textContent=stamp(edge==="right"?next.start+next.length:next.start,rate());
      };
      segment.onpointercancel=segment.onlostpointercapture=()=>{
        segment.onpointermove=segment.onpointerup=segment.onlostpointercapture=null;
        caption.textContent=cue.name||label("cue");
        segment.style.left=100*cue.start/end+"%";
        segment.style.width=100*cue.length/end+"%";
      };
      segment.onpointerup=()=>{
        segment.onpointercancel();
        if(next&&!working()) mutate(()=>{Object.assign(cue,next);doc().selected=cue.id;});
      };
    };
    segment.onkeydown=e=>{
      if(working()||!["ArrowLeft","ArrowRight"].includes(e.key)) return;
      e.preventDefault();
      const step=e.key==="ArrowLeft"?-1:1;
      const next=arrange(cue,"move",cue.start+step/rate(),duration,rate());
      mutate(()=>{Object.assign(cue,next);doc().selected=cue.id;});
      timeline.querySelector("[aria-current=true]")?.focus();
    };
  }
  return {reset,range,preview,decorate,editRange,position:()=>position,seek};
}
