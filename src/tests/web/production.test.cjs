const {test,before} = require("node:test");
const assert = require("node:assert/strict");

let a,p;
before(async()=>{
  a=await import("../../web/arrange.js");
  p=await import("../../web/production.js");
});
const cue=()=>({id:"a",name:"Intro",brief:"Rhythmic hip-hop intro",start:1.5,length:4,offset:1,level:0,track:"music",fade:1,song:"music"});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("NTSC, 24, 25 and 60 fps use integer frames and a non-drop clock",()=>{
  for(const [setting,rate] of [["30000/1001",30000/1001],["24",24],["25",25],["60",60]]) {
    assert.equal(a.frameRate(setting),rate);
    for(const n of [1,17,9000,248401]) {
      const t=a.arrange(cue(),"move",n/rate,Infinity,rate).start;
      assert.equal(Math.round(t*rate),n);
    }
    assert.equal(a.stamp(3661*Math.round(rate)/rate,rate),"01:01:01:00");
  }
});
test("left and right trims respect source bounds, fades, automation and a punched region",()=>{
  const points=[[0,0],[2,-6],[4,0]];
  const clip={...cue(),automation:points,patch:{song:"vocals",start:1,end:3}};
  const shorter=a.arrange(clip,"left",2,10);
  assert.equal(shorter.offset,1.5);
  assert.deepEqual(shorter.automation,[[0,-1.5],[1.5,-6],[3.5,0]]);
  assert.equal(shorter.patch.start,.5);
  assert.equal(a.arrange(clip,"right",30,6).length,5);
  assert.equal(a.arrange(clip,"left",0,6).offset,0);
  assert.equal(a.arrange(clip,"right",1.9,6).length,3);
  assert.equal(a.arrange(clip,"left",3,6).patch.start,0);
  assert.equal(clip.patch.start,1);
  assert.deepEqual(clip.automation,points);
  assert.deepEqual(a.arrange({...cue(),automation:points},"right",4.5).automation,[[0,0],[2,-6],[3,-3]]);
});
test("1,200 seeded edits retain an in-bounds source range",()=>{
  let seed=97;
  for(let i=0;i<1200;i++) {
    seed=(1664525*seed+1013904223)>>>0;
    const clip=a.arrange(cue(),["left","right","move"][i%3],seed/2**32*20-4,8,30000/1001);
    assert.ok(clip.start>=0&&clip.offset>=0&&clip.length>=.08&&clip.offset+clip.length<=8.0000001);
    assert.ok(clip.fade<=clip.length/2);
  }
});
test("a waveform is fetched once per take with two concurrent scans and bounded storage",async()=>{
  let active=0,max=0,count=0;
  const read=a.envelopes(async key=>{
    count++;max=Math.max(max,++active);
    await tick();active--;
    if(key===-1) throw new Error("missing");
    return key;
  });
  await Promise.all([0,0,...Array.from({length:64},(_,i)=>i)].map(read));
  assert.equal(max,2);assert.equal(count,64);
  await read(0);assert.equal(count,64);
  await read(64);await read(0);assert.equal(count,66);
  await assert.rejects(read(-1),/missing/);
  await tick();await assert.rejects(read(-1),/missing/);
});
test("chapter planning handles trims, long chapters, non-Latin text and estimated lengths",()=>{
  let id=0;
  const plan=p.planScore([{text:" "},{chapter:"A",text:"A storm",start:20,end:25},
    {chapter:"A",text:"Rain",start:24,end:27},{chapter:"B",text:"Joy",start:27,end:1227.1},
    {chapter:"C",text:"你好世界很美好的早上我们出发"}, {chapter:"D",text:"Lost"}, {chapter:"E",text:"Home"}],()=>String(++id));
  assert.equal(plan.estimated,3);assert.equal(plan.cues.length,7);
  assert.equal(plan.cues[0].length,7);assert.match(plan.cues[0].brief,/minor/);
  assert.equal(plan.cues[4].start,1227.1);
  assert.ok(plan.cues.every(c=>c.length<=600&&c.fade<=c.length/2&&!c.song));
  assert.throws(()=>p.planScore([{text:"test",start:90000,end:90001}],()=>""),/24 h/);
  const request=p.requestFor(cue(),{notes:"quiet"},"work",{start:1,end:2});
  assert.equal(request.workspace,"work");assert.equal(request.duration,1.5);
  assert.equal(request.seed,-1);assert.equal(request.caption,"Rhythmic hip-hop intro. quiet. Intro");
});
test("gain points are ordered and replace an existing point in the same sample",()=>{
  assert.deepEqual(p.pointAt([[0,1],[1,2]],.000001,-12),[[.000001,-12],[1,2]]);
  assert.deepEqual(p.pointAt([],2,4),[[2,4]]);
  assert.equal(p.preset("warm").effects.music.compression,35);
  assert.equal(p.preset("dialogue").duck,12);
});

class Element {
  constructor(text="",value="") {
    Object.assign(this,{textContent:text,value,children:[],style:{setProperty(k,v){this[k]=v;}},
      dataset:{},validity:{valid:true},isConnected:true,clientWidth:150,paused:true,currentTime:0,readyState:1});
  }
  get valueAsNumber(){return this.value===""?NaN:+this.value;}
  replaceChildren(...items){this.children=items;this.value=items[0]?.value||"";}
  prepend(item){this.children.unshift(item);}
  append(item){this.children.push(item);}
  querySelector(){return {focus(){}};}
  reportValidity(){return this.validity.valid;}
  getContext(){return {fillRect(){},lineTo(){},moveTo(){},beginPath(){},stroke(){}};}
  setPointerCapture(){}
  getBoundingClientRect(){return {width:500};}
  click(){this.onclick?.();}
  removeAttribute(name){delete this[name];}
  async play(){this.paused=false;this.onplay?.();}
  pause(){this.paused=true;}
}
function fixture(t,handler) {
  const nodes=new Map(),el=name=>{
    if(!nodes.has(name)) nodes.set(name,new Element());
    return nodes.get(name);
  };
  const doc={cues:[cue()],selected:"a",mix:{},kind:"video",notes:""};
  const messages=[],calls=[];
  globalThis.document=Object.assign(new EventTarget(),{createElement:()=>new Element()});
  globalThis.Option=Element;
  globalThis.requestAnimationFrame=()=>42;
  globalThis.cancelAnimationFrame=()=>{};
  t.after(()=>{for(const key of ["Option","requestAnimationFrame","cancelAnimationFrame","document"]) delete globalThis[key];});
  el("project").open=true;el("bus").value="music";
  const hooks={
    el,doc:()=>doc,current:()=>doc.cues.find(c=>c.id===doc.selected),workspace:()=>"book",
    takes:new Map([["music",{id:"music",seconds:20,title:"M"}],["alt",{id:"alt",seconds:4,title:"A"}]]),
    label:key=>key,feedback:(message)=>messages.push(message),working:()=>false,canPlay:c=>!!c?.song,
    ask:async()=>true,mutate(change){change();prod.editor();prod.actions();},
    async api(path,data){
      calls.push({path,data});
      const value=await handler?.(path,data);
      return {json:async()=>value};
    },
    rows(){arr.range(6);},actions(){prod.actions();},flush:async()=>{},refreshLibrary(){},loadTakes:async()=>{},
  };
  const arr=a.setupArrange(hooks);
  const prod=p.setupProduction({...hooks,arrange:arr});
  arr.reset();arr.range(6);prod.reset();prod.editor();prod.actions();
  return {el,arr,prod,hooks,doc,messages,calls};
}

test("frame steps, dragging, keyboard nudges and video drift follow a cue audition",async t=>{
  const {el,arr,doc}=fixture(t,()=>({step:48000,peaks:[0,10,240,1,6]}));
  const clip=doc.cues[0];clip.automation=[[0,1],[1,-1]];
  el("fps").value="25";el("fps").onchange();
  el("next").click();el("back").click();assert.equal(arr.position(),0);
  el("seek").value=1;el("seek").oninput();el("spot").click();
  assert.equal(clip.start,1);
  const segment=new Element("Intro");
  arr.decorate(segment,clip,new Element());await tick();
  assert.equal(segment.children[0].height,64);
  segment.onkeydown({key:"ArrowRight",preventDefault(){}});
  assert.equal(clip.start,1.04);
  segment.onpointerdown({button:0,target:segment,clientX:0,isPrimary:true,pointerId:1});
  segment.onpointermove({clientX:100});segment.onpointerup();
  assert.equal(clip.start,2.24);
  const v=el("video"),audio=el("audio");
  el("file").files=[new Blob(["test"])];el("picture").click();el("file").onchange();
  v.duration=20;v.onloadedmetadata();
  el("transport").click();assert.equal(v.paused,false);
  el("transport").click();assert.equal(v.paused,true);
  arr.preview(2);audio.duration=4;audio.currentTime=1.5;
  el("transport").click();assert.equal(v.currentTime,3.5);
  v.currentTime=0;audio.onseeked();assert.equal(v.currentTime,3.5);
  audio.onwaiting();assert.equal(v.paused,true);audio.onplaying();audio.onpause();
  document.hidden=true;document.dispatchEvent(new Event("visibilitychange"));
  v.onerror();arr.reset();assert.equal(v.src,undefined);
});
test("presets, per-track overrides, points, existing replacement and independent separated stems",async t=>{
  const {el,arr,doc,prod}=fixture(t,(path,data)=>data.install?{ready:true}:{install:true});
  el("film").click();assert.equal(doc.mix.ceiling,-3);
  el("bus").value="voice";el("bus").onchange();
  el("room").value="40";el("room").onchange();assert.equal(doc.mix.effects.voice.room,40);
  el("ceiling").value="-2";el("ceiling").onchange();assert.equal(doc.mix.ceiling,-2);
  arr.seek(3);el("at-cursor").click();el("point-level").value="-6";el("point").click();
  assert.deepEqual(doc.cues[0].automation,[[1.5,-6]]);
  el("points").children[0].click();assert.equal(doc.cues[0].automation.length,0);
  el("point").click();el("alt").value="alt";el("alt").onchange();el("apply").click();
  assert.equal(doc.cues[0].patch.song,"alt");
  el("original").click();await el("separate").onclick();assert.equal(doc.cues.length,2);
  assert.equal(doc.cues[0].part,"instrumental");assert.equal(doc.cues[1].part,"vocals");
  assert.notEqual(doc.cues[0].automation,doc.cues[1].automation);
  doc.selected="";prod.editor();prod.reset();
});
test("Voicebox import is read-only and scoring creates a local session per unassigned cue",async t=>{
  const {el,doc,calls}=fixture(t,path=>{
    if(path==="/api/ds/voicebox") return {items:[{id:"project",name:"Story"}]};
    if(path.startsWith("/api/ds/voicebox/")) return {passages:[{text:"An opening"}]};
    if(path==="/api/sessions") return {id:"generated"};
    return {status:"complete",samples:480000,title:"First"};
  });
  await el("read-projects").onclick();await el("plan").onclick();
  assert.equal(doc.cues.length,2);
  assert.equal(calls.filter(c=>c.data).length,0);
  await el("score").onclick();
  assert.equal(doc.cues[1].song,"generated");
  assert.match(calls.find(c=>c.path==="/api/sessions").data.caption,/^Instrumental/);
  doc.selected="a";el("in").value="1";el("out").value="3";
  await el("generate").onclick();
  assert.deepEqual(doc.cues[0].patch,{start:1,end:3,song:"generated"});
});
test("cancel during submission stops the new session without overwriting the selection",async t=>{
  const request=Promise.withResolvers();
  const {el,doc,calls}=fixture(t,path=>path==="/api/sessions"?request.promise:{});
  const work=el("generate").onclick();
  await tick();el("cancel-job").click();
  request.resolve({id:"late"});await work;
  assert.ok(calls.some(call=>call.path==="/api/sessions/late/stop"));
  assert.equal(doc.cues[0].patch,undefined);
});
test("an edit during generation wins over a late response",async t=>{
  const result=Promise.withResolvers();
  const {el,doc,messages}=fixture(t,path=>path==="/api/sessions"?{id:"song"}:result.promise);
  el("in").value="4";el("out").value="2";el("generate").click();assert.match(messages.at(-1),/0.08/);
  el("in").value="1";const work=el("generate").onclick();await tick();
  doc.cues[0].brief="New direction";
  result.resolve({status:"complete",samples:480000});await work;
  assert.equal(doc.cues[0].patch,undefined);assert.equal(messages.at(-1),"draftChanged");
});
