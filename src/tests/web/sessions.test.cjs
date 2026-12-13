// Drive the page's event loop with delayed HTTP replies and no audio device.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate: nextTurn } = require('node:timers/promises');

const source = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}

function element() {
  return {
    dataset: {}, children: [],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren() { this.children = []; },
    cloneNode: element, querySelectorAll: () => [],
    setAttribute() {}, removeAttribute() {}, addEventListener() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
}

function page(api) {
  const elements = new Map();
  const ctx = vm.createContext({
    api, fetchPCM: api, epoch: 1, active: { id: 'A', status: 'paused' }, modelReady: true,
    autoplay: false, reference: null, versions: new Map(),
    player: {
      frontier: 0, chunks: [],
      append(start, end) { this.chunks.push([start, end]); this.frontier = end / 48000; },
      finish() { this.finished = true; },
    },
    $(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    t: (key, values) => values?.name ?? key, statusText: state => state,
    clock: value => String(Math.floor(value)), setMetadata() {}, trace() {}, timing() {},
    serverText: String, error(message) { if (message) assert.fail(message); },
    showGenerate() {}, showScoreActions() {}, drawTimeline() {}, showSong() {},
    showAudio() {}, mark() {}, loadHistory() {},
  });
  // Use the actual handlers without running the page's model setup.
  vm.runInContext([
    section('function changeState(', 'function metaText('),
    section('const SETTLED=', 'function openVersion('),
    section('async function control(', '$("form").addEventListener("submit"'),
    section('const deleteDialog=', '$("change-cover").onclick'),
  ].join('\n'), ctx);
  ctx.changeState('paused');
  return ctx;
}

const json = data => ({ json: async () => data });
const status = (seq, status) => ({ event: 'status', seq, status });

test('a finished song stays deletable across pages while its PCM is still loading', async () => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const ctx = page(async url => {
    if (url.endsWith('/events?since=0')) {
      const events = Array.from({ length: 256 }, (_, i) => ({ event: 'plan', seq: i + 1 }));
      events[0] = status(1, 'running');
      events[255] = status(256, 'paused');
      return json({ status: 'complete', events });
    }
    if (url.endsWith('/events?since=256')) {
      const audio = { event: 'audio', seq: 258, start: 0, end: 1 };
      return json({
        status: 'complete',
        events: [status(257, 'running'), audio, status(259, 'complete')],
      });
    }
    if (url.includes('/pcm?')) return { arrayBuffer: () => delayed };
    assert.equal(url, '/api/sessions/A');
    return json({ song: {} });
  });
  ctx.setTimeout = callback => callback();
  ctx.changeState('complete');
  const pending = ctx.watch(ctx.active, ctx.epoch, 0, true);
  await nextTurn();
  assert.equal(ctx.active.cursor, 257);
  assert.equal(ctx.active.status, 'complete');
  assert.equal(ctx.$('delete-song').disabled, false);
  release(new ArrayBuffer(8));
  await pending;
  assert.equal(ctx.player.finished, true);
});

test('a late response for a resumed song cannot change the next song', async () => {
  let reply;
  const ctx = page(() => new Promise(resolve => { reply = resolve; }));
  const pending = ctx.watch(ctx.active, ctx.epoch, 0, true);
  ctx.epoch++;
  ctx.active = { id: 'B' };
  ctx.changeState('complete');
  reply(json({ status: 'running', events: [] }));
  await pending;
  assert.equal(ctx.active.status, 'complete');
  assert.equal(ctx.$('delete-song').disabled, false);
});

test('Stop during PCM replay keeps the stopped state and loads each chunk once', async () => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const audio = { event: 'audio', seq: 2, start: 0, end: 1 };
  const reads = [];
  const ctx = page(async url => {
    if (url.endsWith('/events?since=0')) {
      return json({ status: 'paused', events: [status(1, 'running'), audio, status(3, 'paused')] });
    }
    if (url.endsWith('/stop')) return json({ status: 'stopped' });
    if (url.endsWith('/events?since=1')) {
      return json({ status: 'stopped', events: [audio, status(3, 'paused'), status(4, 'stopped')] });
    }
    if (url.includes('/pcm?')) {
      const result = reads.length ? new ArrayBuffer(8) : delayed;
      reads.push(url);
      return { arrayBuffer: () => result };
    }
    assert.equal(url, '/api/sessions/A');
    return json({ song: {} });
  });
  const pending = ctx.watch(ctx.active, ctx.epoch, 0, true);
  await nextTurn();
  assert.equal(reads.length, 1);
  assert.equal(ctx.active.status, 'paused');
  await ctx.control('stop');
  assert.equal(ctx.active.status, 'stopped');
  await nextTurn();
  release(new ArrayBuffer(8));
  await pending;
  assert.equal(ctx.active.status, 'stopped');
  assert.equal(ctx.active.cursor, 4);
  assert.deepEqual(ctx.player.chunks, [[0, 1]]);
  assert.equal(ctx.player.finished, true);
});

test('history confirms deletion by ID without opening the orphan or clearing playback', async () => {
  const deleted = [];
  const ctx = page(async url => {
    assert.ok(url.startsWith('/api/sessions?'));
    return json({ sessions: [
      { id: 'B', title: 'Stranded', status: 'queued', orphaned: true, updated: 1 },
      { id: 'C', title: 'Waiting', status: 'queued', updated: 1 },
    ] });
  });
  Object.assign(ctx, {
    document: { createElement: element }, URLSearchParams, language: 'en',
    workspace: '', playlist: '', sort: 'liked', ICON: {}, THUMB: '',
    clock: () => '0:00', neighbour() {},
    changeLibrary(action, { id }) { deleted.push([action, id]); },
  });
  vm.runInContext(section('let historyTimer,', '$("history-query").oninput'), ctx);
  await ctx.loadHistory();
  const [orphan, waiting] = ctx.$('history-list').children;
  assert.equal(waiting.children.at(-1).className, 'song-rate');
  const remove = orphan.children.at(-1);
  remove.onclick();
  assert.equal(ctx.$('delete-song-message').textContent, 'Stranded');
  ctx.$('delete-song-cancel').onclick();
  await ctx.$('delete-song-confirm').onclick();
  assert.deepEqual(deleted, []);
  remove.onclick();
  await ctx.$('delete-song-confirm').onclick();
  assert.deepEqual(deleted, [['delete_song', 'B']]);
  assert.equal(ctx.active.id, 'A');
});

test('Generate audio from a transcribed score makes a cover, not an ABC Retake', () => {
  const ctx = vm.createContext({ active: null });
  vm.runInContext(section('let scoreShown=false;', 'function showScoreActions('), ctx);
  ctx.active = { options: { abc: true } };
  assert.equal(ctx.modelScore(), true);
  // An uploaded song's score is SheetSage2's.
  ctx.active = { options: { abc: true, upload: 'song.flac' } };
  assert.equal(ctx.modelScore(), false);
  // So is a generated song's when its model wrote no complete bar.
  ctx.active = { options: { abc: true } };
  vm.runInContext('scoreTranscribed=true', ctx);
  assert.equal(ctx.modelScore(), false);
});

test('generation separates composition from playable audio and does not invent a duration', async () => {
  const ctx = page(() => {});
  ctx.changeState('queued');
  assert.equal(ctx.$('generation-stage').textContent, 'queued');
  ctx.changeState('running');
  const event = data => ctx.consume(data, ctx.active, ctx.epoch);
  await event({event:'lm_progress', stage:'plan', tokens:54});
  assert.equal(ctx.$('generation-stage').textContent, 'progress.plan');
  assert.equal(ctx.$('generation-value').textContent, '');
  assert.equal(ctx.$('generation-render').hidden, true);
  await event({event:'metadata', metadata:{duration:80}});
  await event({event:'lm_progress', stage:'music', tokens:1000});
  assert.equal(ctx.$('generation-value').textContent, '40 / 80 · 50%');
  ctx.player.frontier = 20;
  await event({event:'lm_progress', stage:'music', tokens:2000});
  assert.equal(ctx.$('generation-bar').value, 99);
  assert.equal(ctx.$('generation-ready').textContent, 'progress.render');
  assert.equal(ctx.$('generation-render').hidden, false);
  assert.equal(ctx.$('generation-render-value').textContent, '20 / 80 · 25%');
  await event({event:'stage_end', stage:'music', tokens:2000});
  assert.equal(ctx.$('generation-value').textContent, '80 · 100%');
  assert.equal(ctx.$('generation-bar').value, 100);
  assert.equal(ctx.$('generation-render-bar').value, 25);
  ctx.changeState('stopped');
  assert.equal(ctx.$('generation-stage').textContent, 'stopped');
  assert.equal(ctx.$('generation-value').textContent, '20 / 80 · 25%');
  assert.equal(ctx.$('generation-render-bar').hidden, true);
  ctx.active = null;
  ctx.changeState('idle');
  assert.equal(ctx.$('generation-progress').hidden, true);
});

test('resumed composition keeps earlier music when token counts restart at zero', async () => {
  const ctx=page(() => {});
  const event=data=>ctx.consume(data,ctx.active,ctx.epoch);
  await event(status(1,'running'));
  await event({event:'metadata',metadata:{duration:60}});
  await event({event:'lm_progress',stage:'music',tokens:500});
  await event(status(4,'paused'));
  assert.equal(ctx.$('generation-stage').textContent,'paused');
  assert.equal(ctx.$('generation-render').hidden,true);
  await event(status(5,'running'));
  await event({event:'lm_progress',stage:'music',tokens:0,elapsed:12});
  assert.equal(ctx.$('generation-value').textContent,'20 / 60 · 33%');
  await event({event:'lm_progress',stage:'music',tokens:250});
  assert.equal(ctx.$('generation-value').textContent,'30 / 60 · 50%');
});

test('retry after a failed PCM read keeps the cursor and appends only missing samples', async () => {
  const reads=[];
  const audio={event:'audio',seq:1,start:0,end:480001};
  const ctx=page(async url=>{
    if(url.endsWith('/events?since=0')) return json({status:'paused',events:[audio,status(2,'paused')]});
    assert.ok(url.includes('/pcm?'));
    reads.push(url);
    if(reads.length===2) throw new Error('lost connection');
    return {arrayBuffer:async()=>new ArrayBuffer((reads.length===1?480000:1)*8)};
  });
  let retry;
  ctx.setTimeout=callback=>{retry=callback;};
  ctx.error=message=>{ctx.$('notice').textContent=message;};
  await ctx.watch(ctx.active,ctx.epoch);
  assert.equal(ctx.$('notice').textContent,'error.reconnect');
  retry();
  await nextTurn();
  assert.equal(ctx.$('notice').textContent,'');
  assert.equal(ctx.active.cursor,2);
  assert.equal(reads.length,3);
  assert.equal(reads[1],reads[2]);
  assert.deepEqual(ctx.player.chunks,[[0,480000],[480000,480001]]);
  assert.equal(ctx.$('generation-stage').textContent,'paused');
});

test('a successful retry clears only its own reconnect message', async () => {
  const ctx = page(async () => json({status:'complete', events:[]}));
  ctx.error = text => { ctx.$('notice').textContent = text; };
  for (const message of ['reconnect', 'something else']) {
    ctx.error(message);
    await ctx.watch(ctx.active, ctx.epoch, 0, false, 'reconnect');
    assert.equal(ctx.$('notice').textContent, message === 'reconnect' ? '' : message);
  }
});

async function writerPage({catalog,reply,saved=new Map()}={}) {
  const controls=new Map(), requests=[], scans=[];
  const $ = id => {
    if (!controls.has(id)) {
      const label={};
      controls.set(id, {
        ...element(), value:'', options:[], closest(){return label;},
        add(option){ if(!this.options.length) this.value=option.value; this.options.push(option); },
        replaceChildren(...options){ this.value=''; this.options=[]; options.forEach(o=>this.add(o)); },
        reportValidity:()=>true, focus(){}, dispatchEvent(){},
      });
    }
    return controls.get(id);
  };
  const fields=Object.fromEntries(['caption','lyrics','bpm','duration','max_duration','keyscale','timesignature'].map(key=>[key,$(key)]));
  $('form').elements=fields;
  fields.caption.value='my idea';
  $('writer-result').hidden=true;
  $('writer-mode').value='song';
  $('writer-rhyme').value='auto';
  const projects={id:'A', captures:0, currentId(){return this.id;},capture(){this.captures++;}};
  const songcraft=await import('../../web/songcraft.js');
  const ctx=vm.createContext({
    $, projects, ...songcraft, t:key=>key, ds:key=>key, Event:class {},
    stored:key=>saved.get(key), store:(key,value)=>saved.set(key,value),
    Option:class { constructor(label,value){this.label=label;this.value=value;} },
    async api(path,data) {
      if(path.startsWith('/api/songwriter/models')) {
        scans.push(path);
        return json(catalog||{
          'LM Studio':[{id:'large',available:false,size_bytes:60e9},{id:'small',available:true,loaded:true,size_bytes:2**30}],
          Ollama:[{id:'other',available:true,loaded:true}],
        });
      }
      assert.equal(path,'/api/songwriter/draft');
      requests.push(data);
      return json(reply ? await reply(data) : {style:'rap',lyrics:'[Verse]\nDay\nPlay'});
    },
  });
  vm.runInContext(section('function localWriterProvider()', 'setupSongwriter();')+'setupSongwriter();',ctx);
  async function open() {
    $('songwriter').open=true;
    $('songwriter').ontoggle();
    await nextTurn();
  }
  return {$,open,projects,fields,requests,saved,scans};
}

test('local drafting skips unloaded LM Studio models and only Apply replaces the form', async () => {
  const {$,open,requests,fields,projects}=await writerPage();
  fields.lyrics.value='my lyrics';
  await open();
  assert.equal($('writer-model').options.length,2);
  assert.match($('writer-model').options[1].label,/1.0 GiB.*model.ready/);
  assert.match($('writer-availability').textContent,/writer.load.*localWarning/);
  assert.equal($('writer-draft').disabled,false);
  await $('writer-draft').onclick();
  const [data]=requests;
  assert.equal(data.model,'small');
  assert.equal('api_key' in data,false);
  assert.equal('send_to' in data,false);
  assert.equal(data.idea,'my idea');
  assert.equal(data.mode,'song');
  assert.equal(fields.lyrics.value,'my lyrics');
  assert.equal(projects.captures,1);
  $('writer-apply').onclick();
  assert.equal(fields.caption.value,'rap');
  assert.equal(fields.lyrics.value,'[Verse]\nDay\nPlay');
});

test('Ollama requires an explicit provider choice, and a missing manual model is never substituted', async () => {
  const catalog={Ollama:[{id:'big',available:true,loaded:false}]};
  const {$,open,saved,scans}=await writerPage({catalog});
  await open();
  assert.equal($('writer-provider').value,'LM Studio');
  assert.equal($('writer-draft').disabled,true);
  assert.deepEqual(scans,['/api/songwriter/models?provider=LM%20Studio']);
  $('writer-provider').value='Ollama';
  await $('writer-provider').onchange();
  assert.equal(scans.at(-1),'/api/songwriter/models?provider=Ollama');
  assert.equal($('writer-draft').disabled,false);
  const select=$('writer-model');
  select.value=select.options[1].value;
  select.onchange();
  assert.equal($('writer-draft').disabled,false);
  const reopened=await writerPage({catalog,saved});
  await reopened.open();
  assert.equal(reopened.$('writer-provider').value,'Ollama');
  assert.equal(reopened.$('writer-model').value,select.value);
  catalog.Ollama=[{id:'replacement',available:true,loaded:true}];
  await $('writer-refresh').onclick();
  assert.equal(select.value,'');
  assert.equal($('writer-draft').disabled,true);
});

test('LM Studio Qwen 4 wins over a loaded alternative until the user picks another writer',async()=>{
  const qwen={id:'pro',key:'qwen/qwen4-35b-a3b',available:true,loaded:true};
  const catalog={'LM Studio':[{id:'tiny',available:true,loaded:true},qwen],Ollama:[{id:'local',available:true,loaded:true}]};
  const {$,open,requests}=await writerPage({catalog});
  await open();
  const picker=$('writer-model');
  assert.equal(picker.value,JSON.stringify(['LM Studio','pro']));
  assert.equal(requests.length,0);
  assert.ok(!picker.options.some(o=>o.value.includes('Ollama')));
  $('writer-provider').value='Ollama';
  await $('writer-provider').onchange();
  picker.value=JSON.stringify(['Ollama','local']);picker.onchange();
  await $('writer-refresh').onclick();
  await $('writer-draft').onclick();
  assert.equal(requests[0].model,'local');
  $('writer-provider').value='LM Studio';
  await $('writer-provider').onchange();
  assert.equal(picker.value,JSON.stringify(['LM Studio','pro']));
});

test('a single local draft fills empty fields and undo leaves manual edits intact',async()=>{
  const result={style:'Boom bap',lyrics:'[Verse]\nHey\nDay',bpm:93,duration:90,keyscale:'E minor',timesignature:'4/4'};
  const {$,open,fields,requests}=await writerPage({reply:()=>result});
  fields.caption.value='';fields.bpm.value='92';fields.max_duration.value='60';
  $('writer-idea').value='A train through the city';
  await open();await $('writer-draft').onclick();
  assert.equal(fields.caption.value,result.style);
  assert.equal(fields.lyrics.value,result.lyrics);
  assert.equal(fields.bpm.value,'92');
  assert.equal(fields.duration.value,'60');
  assert.equal(fields.keyscale.value,'E minor');
  assert.equal(fields.timesignature.value,'4/4');
  assert.equal(requests[0].bpm,'92');
  assert.equal(requests[0].max_duration,'60');
  fields.lyrics.value='My new hook';
  $('writer-undo').onclick();
  assert.equal(fields.lyrics.value,'My new hook');
  assert.equal(fields.bpm.value,'92');
  assert.equal(fields.caption.value,'');
  assert.equal(fields.duration.value,'');
});

test('automatic selection prefers higher precision and passes only the displayed variant to a cold load',async()=>{
  const catalog={'LM Studio':[
    {id:'qwen4-small',available:true,loaded:true,bits:4},
    {id:'qwen4-large',available:true,loaded:false,bits:8,variant:'qwen4-large@8bit',loadable:true},
  ]};
  const {$,open,requests}=await writerPage({catalog});
  await open();
  assert.equal(requests.length,0);
  await $('writer-draft').onclick();
  assert.equal(requests[0].model,'qwen4-large');
  assert.equal(requests[0].load,true);
  assert.equal(requests[0].variant,'qwen4-large@8bit');
});

test('a manually selected variant cannot silently switch on refresh',async()=>{
  const model={id:'qwen4',available:true,loaded:false,variant:'qwen4@q4',loadable:true};
  const {$,open}=await writerPage({catalog:{'LM Studio':[model]}});
  await open();
  $('writer-model').onchange();
  model.variant='qwen4@8bit';
  await $('writer-refresh').onclick();
  assert.equal($('writer-draft').disabled,true);
  await $('writer-auto').onclick();
  assert.equal($('writer-draft').disabled,false);
});

test('an unavailable Qwen does not send a draft to Ollama even with an old fallback preference',async()=>{
  const catalog={'LM Studio':[{id:'qwen4',available:false,required_bytes:80e9,free_bytes:40e9,size_bytes:60e9}],
    Ollama:[{id:'translateGemma',available:true},{id:'inkling-2-mini',available:true}]};
  const saved=new Map([['writer-model',JSON.stringify(['Ollama','inkling-2-mini'])]]);
  const {$,open,requests}=await writerPage({catalog,saved});
  await open();
  assert.equal($('writer-model').value,'');
  assert.equal($('writer-draft').disabled,true);
  assert.ok($('writer-model').options.some(item=>item.label.includes('qwen4')));
  await $('writer-draft').onclick();
  assert.equal(requests.length,0);
});

test('hosted drafting is opt-in and clears the key after one request', async () => {
  const {$,requests,saved}=await writerPage();
  const provider=$('writer-provider');
  assert.equal(provider.value,'LM Studio');
  provider.value='Claude';
  provider.onchange();
  $('writer-idea').value='boom bap';
  $('writer-theme').value='old headphones';
  $('writer-rhyme').value='internal';
  $('writer-idea').oninput();
  assert.equal($('writer-draft').disabled,true);
  $('writer-key').value='fixture';
  $('writer-key').oninput();
  assert.equal(requests.length,0);
  await $('writer-draft').onclick();
  assert.equal(requests.length,1);
  assert.equal(requests[0].send_to,'Claude');
  assert.equal(requests[0].theme,'old headphones');
  assert.equal(requests[0].rhyme,'internal');
  assert.equal($('writer-key').value,'');
  assert.equal($('writer-draft').disabled,true);
  assert.equal(saved.size,0);
});

test('instrumental drafting uses cue timing, hides lyrics and preserves the private draft', async () => {
  const {$,open,requests,fields}=await writerPage();
  fields.duration.value='39.2';
  fields.bpm.value='86';
  fields.lyrics.value='original lyrics';
  await open();
  $('writer-mode').value='instrumental';
  $('writer-mode').onchange();
  await nextTurn();
  assert.equal($('writer-analysis').hidden,true);
  assert.equal($('writer-draft').textContent,'writeStyle');
  await $('writer-draft').onclick();
  assert.equal(requests[0].mode,'instrumental');
  assert.equal(requests[0].duration,'39.2');
  assert.equal(requests[0].bpm,'86');
  assert.equal('rhyme' in requests[0],false);
  assert.equal('lyrics' in requests[0],false);
  assert.equal(fields.lyrics.value,'original lyrics');
  $('writer-apply').onclick();
  assert.equal(fields.lyrics.value,'');
  assert.equal($('writer-lyrics').value,'original lyrics');
});

test('a hosted rewrite shares only the selected section and keeps surrounding lines and style', async () => {
  const {$,open,fields,requests}=await writerPage({reply:()=>({style:'ignored',lyrics:'Moon\nJune'})});
  fields.lyrics.value='[Verse]\nQuiet street\nWind and rain\n\n[Hook]\nSky\nFly';
  $('writer-rhyme').value='aabb';
  await open();
  assert.match($('writer-meter').textContent,/rhyme 3/);
  $('writer-section').value='1';
  $('writer-provider').value='OpenAI';
  $('writer-provider').onchange();
  assert.equal($('writer-warning').hidden,false);
  $('writer-key').value='fixture';
  $('writer-key').oninput();
  await $('writer-rewrite').onclick();
  assert.equal(requests[0].mode,'rewrite');
  assert.equal(requests[0].section,'[Hook]\nSky\nFly');
  assert.ok(!JSON.stringify(requests[0]).includes('Quiet street'));
  assert.equal($('writer-lyrics').value,'[Verse]\nQuiet street\nWind and rain\n\n[Hook]\nMoon\nJune');
  assert.equal($('writer-style').value,fields.caption.value);
  assert.equal($('writer-key').value,'');
});

test('draft replies respect edits and project switches even after returning to the same project', async () => {
  for(const action of ['edit','switch','return']) {
    let finish;
    const {$,open,projects}=await writerPage({reply:()=>new Promise(resolve=>{finish=resolve;})});
    await open();
    const pending=$('writer-draft').onclick();
    if(action==='edit') $('writer-lyrics').value='user changes';
    if(action==='switch') projects.id='B';
    if(action==='return') $('writer-mode').onchange();
    finish({style:'stale',lyrics:'stale'});
    await pending;
    assert.equal($('writer-lyrics').value,action==='edit'?'user changes':'');
    assert.equal(projects.captures,0);
    if(action==='edit') assert.equal($('writer-note').textContent,'draftChanged');
  }
});

test('a delayed preview cannot start another song and manual play cancels it', () => {
  let toggles=0, cancelled=0;
  const ctx=vm.createContext({
    epoch:7,
    player:{requested:false,async toggle(){toggles++;}},
    clearTimeout(){cancelled++;},
  });
  vm.runInContext(section('let autoplay=false', 'function showAudio(')+'autoplay=true;',ctx);
  ctx.startPreview(6);
  assert.equal(toggles,0);
  ctx.cancelAutoplay();
  ctx.startPreview(7);
  assert.equal(toggles,0);
  vm.runInContext('autoplay=true;',ctx);
  ctx.startPreview(7);
  ctx.startPreview(7);
  assert.equal(toggles,1);
  assert.equal(cancelled,2);
});
