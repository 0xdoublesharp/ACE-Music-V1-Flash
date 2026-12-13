const assert=require("node:assert/strict");
const {test,before}=require("node:test");
const vm=require("node:vm");
const fs=require("node:fs");
let pcm16, recordVoice, insertTranscript;
before(async()=>({pcm16,recordVoice,insertTranscript}=await import("../../web/dictation.js")));

test("dictation converts 48 kHz floats to bounded little endian mono PCM",()=>{
  const result=pcm16(new Float32Array([1,1,1,-1,-1,-1,0,0,0]),48000);
  assert.deepEqual([...new Uint8Array(result)],[255,127,0,128,0,0]);
  assert.equal(pcm16(new Float32Array(44100*31),44100).byteLength,960000);
});

test("voice input appends editable text and preserves intervening edits and limits",()=>{
  const field={value:"Last line", maxLength:40,focus(){},dispatchEvent(e){this.event=e.type}};
  assert.equal(insertTranscript(field,"Last line","New line",true),true);
  assert.equal(field.value,"Last line\nNew line");
  assert.equal(field.event,"input");
  assert.equal(insertTranscript(field,"Last line","stale"),false);
  assert.equal(insertTranscript(field,field.value,"x".repeat(41)),false);
  assert.equal(field.value,"Last line\nNew line");
});

test("the worklet stops at 30 seconds and returns only recorded frames",()=>{
  let Worklet;
  vm.runInNewContext(fs.readFileSync(require.resolve("../../web/mic-worklet.js"),"utf8"),{
    registerProcessor:(_,ctor)=>Worklet=ctor, sampleRate:10,
    AudioWorkletProcessor:class{constructor(){this.port={postMessage:v=>this.sent=v};}},
  });
  const mic=new Worklet();
  assert.equal(mic.process([[new Float32Array(160)]]),true);
  assert.equal(mic.process([[new Float32Array(160)]]),false);
  assert.equal(mic.sent.length,300);
  const short=new Worklet();
  short.process([[new Float32Array([0.25,0.5])]]);
  short.port.onmessage({data:"stop"});
  assert.deepEqual([...short.sent],[0.25,0.5]);
});

test("a late permission grant after cancellation releases every microphone track",async()=>{
  const controller=new AbortController();
  let grant,closed=0,stopped=0;
  const device={getUserMedia:()=>new Promise(resolve=>{grant=resolve;})};
  class Context {resume(){return Promise.resolve()} close(){closed++;return Promise.resolve()} }
  const pending=recordVoice(controller.signal,()=>{},device,Context);
  controller.abort();
  grant({getTracks:()=>[{stop(){stopped++;}},{stop(){stopped++;}}]});
  await assert.rejects(pending);
  assert.equal(stopped,2);
  assert.equal(closed,1);
});

test("the selected speech model stays local and a late transcript cannot follow a project switch",async()=>{
  const fields=new Map(),saved=new Map(),waiting=Promise.withResolvers(),reply=Promise.withResolvers();
  function $(id) {
    if(!fields.has(id)) fields.set(id,Object.assign(new EventTarget(),{
      value:"",hidden:true,dataset:{},focus(){},setAttribute(){},
      replaceChildren(){this.value="";},add(option){if(!this.value) this.value=option.value;},
    }));
    return fields.get(id);
  }
  $("voice-target").value="idea";
  const {setupDictation}=await import("../../web/dictation.js");
  const context=vm.createContext({
    $,stored:k=>saved.get(k),store:(k,v)=>saved.set(k,v),ds:k=>k,t:k=>k,project:()=>"book",
    location:{hostname:"127.0.0.1"},window:Object.assign(new EventTarget(),{AudioContext:class {}}),
    document:new EventTarget(),navigator:{mediaDevices:{getUserMedia(){}}},
    Option:class{constructor(_,value){this.value=value;}},AbortController,Event,
    setTimeout,clearTimeout,setInterval,clearInterval,insertTranscript,
    recordVoice:async()=>new ArrayBuffer(32000),
    async api(path,body,signal){
      if(path==="/api/songwriter/voices") return {json:()=>({models:["large","base"],runtime:true})};
      waiting.resolve({path,body,signal});
      return {json:()=>reply.promise};
    },
  });
  vm.runInContext("("+setupDictation.toString()+")({$,api,ds,t,stored,store,project})",context);
  await $("voice-toggle").onclick();
  assert.equal($("voice-model").value,"large");
  $("voice-model").value="base";$("voice-model").onchange();
  assert.equal(saved.get("voice-model"),"base");
  const pending=$("voice-record").onclick();
  const {path,body,signal}=await waiting.promise;
  assert.equal(path,"/api/songwriter/dictate?model=base");
  assert.equal(body.byteLength,32000);
  $("songwriter").dispatchEvent(new Event("writerreset"));
  assert.equal(signal.aborted,true);
  reply.resolve({text:"Old project"});
  await pending;
  assert.equal($("writer-idea").value,"");
  assert.equal($("voice-settings").hidden,true);
});
