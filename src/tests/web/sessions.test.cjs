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
    api, epoch: 1, active: { id: 'A', status: 'paused' }, modelReady: true,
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
    clock: value => String(Math.floor(value)), setMetadata() {},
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
  await event({event:'metadata', metadata:{duration:80}});
  await event({event:'lm_progress', stage:'music', tokens:1000});
  assert.equal(ctx.$('generation-value').textContent, '40 / 80 · 50%');
  ctx.player.frontier = 20;
  await event({event:'lm_progress', stage:'music', tokens:2000});
  assert.equal(ctx.$('generation-bar').value, 99);
  assert.equal(ctx.$('generation-ready').textContent, 'now.playable');
  ctx.changeState('stopped');
  assert.equal(ctx.$('generation-stage').textContent, 'stopped');
  assert.equal(ctx.$('generation-value').textContent, '20 / 80 · 25%');
  ctx.active = null;
  ctx.changeState('idle');
  assert.equal(ctx.$('generation-progress').hidden, true);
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

test('local drafting skips unloaded models and only Apply replaces the current form', async () => {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {...element(), value:''});
    return elements.get(id);
  };
  const fields = {caption:{value:'my idea',focus(){},dispatchEvent(){}},lyrics:{value:'my lyrics',dispatchEvent(){}}};
  $('form').elements=fields;
  Object.assign($('writer-model'),{
    options:[], add(option){ this.options.push(option); if(!this.value) this.value=option.value; },
  });
  const ctx = vm.createContext({
    $, stored:()=>null, store(){}, t:key=>key, Event:class {},
    Option:class { constructor(label,value){this.label=label;this.value=value;} },
    async api(path,data) {
      if(path==='/api/songwriter/models') return json({
        'LM Studio':[{id:'large',available:false}],Ollama:[{id:'small',available:true}],
      });
      assert.equal(path,'/api/songwriter/draft');
      assert.equal(data.model,'small');
      assert.equal('api_key' in data,false);
      assert.equal('send_to' in data,false);
      assert.equal(data.idea,'my idea');
      return json({style:'rap',lyrics:'[Verse]'});
    },
  });
  vm.runInContext(section('function setupSongwriter()', 'setupSongwriter();')+'setupSongwriter();',ctx);
  $('songwriter').open=true;
  $('songwriter').ontoggle();
  await nextTurn();
  assert.equal($('writer-model').options.length,1);
  assert.equal($('writer-draft').disabled,false);
  await $('writer-draft').onclick();
  assert.equal(fields.lyrics.value,'my lyrics');
  $('writer-apply').onclick();
  assert.equal(fields.caption.value,'rap');
  assert.equal(fields.lyrics.value,'[Verse]');
});

test('hosted drafting is opt-in and clears the key after one request', async () => {
  const controls = new Map();
  const $ = id => {
    if (!controls.has(id)) controls.set(id, {...element(), value:'',options:[]});
    return controls.get(id);
  };
  const requests=[];
  const ctx = vm.createContext({
    $, t:key=>key,
    async api(path,data) {
      requests.push({path,data});
      return json({style:'rap',lyrics:'[Chorus]'});
    },
  });
  vm.runInContext(section('function setupSongwriter()', 'setupSongwriter();')+'setupSongwriter();',ctx);
  const provider=$('writer-provider');
  assert.equal(provider.value,'local');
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
  assert.equal(requests[0].data.send_to,'Claude');
  assert.equal(requests[0].data.theme,'old headphones');
  assert.equal(requests[0].data.rhyme,'internal');
  assert.equal($('writer-key').value,'');
  assert.equal($('writer-draft').disabled,true);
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
