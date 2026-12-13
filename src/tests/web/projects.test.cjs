const assert = require('node:assert/strict');
const {test, before} = require('node:test');

let journal, newCue, setupProjects;
before(async () => {
  ({journal, newCue, setupProjects} = await import('../../web/projects.js'));
});

function project(fields = {}) {
  return {revision:0, kind:'music', notes:'', selected:'', cues:[], draft:{}, ...fields};
}

test('edits made during a write keep their own snapshot and follow the returned revision', async () => {
  const doc = project({revision:4, draft:{lyrics:'First verse'}});
  const first = Promise.withResolvers();
  const writes = [], states = [];
  const log = journal(doc, async snapshot => {
    writes.push(snapshot);
    return writes.length === 1 ? first.promise : {revision:6};
  }, state => states.push(state));
  log.change();
  const saving = log.flush();
  doc.draft.lyrics = 'Revised verse';
  log.change();
  const waiting = log.flush();
  assert.equal(log.dirty(), true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].draft.lyrics, 'First verse');
  first.resolve({revision:5});
  await Promise.all([saving, waiting]);
  await log.flush();
  assert.deepEqual(writes.map(w => [w.revision, w.draft.lyrics]), [[4,'First verse'], [5,'Revised verse']]);
  assert.equal(doc.revision, 6);
  assert.equal(log.dirty(), false);
  assert.equal(states.at(-1), 'saved');
});

test('new cues follow the latest end to the millisecond and leave room for narration', () => {
  const song = newCue(project(), 'a', 'Opening');
  assert.deepEqual(song, {id:'a', name:'Opening', brief:'', song:'', start:0, length:30, fade:1, level:0,
    track:'music', offset:0, pan:0, muted:false});
  for (const kind of ['audiobook', 'video', 'podcast']) {
    const cues = [{start:33.111, length:4.222}, {start:34, length:1}, song];
    const next = newCue(project({kind, cues}), 'b', 'Transition');
    assert.equal(next.start, 37.333);
    assert.equal(next.level, -12);
  }
});

class Element extends EventTarget {
  constructor(text = '', value = '') {
    super();
    Object.assign(this, {textContent:text, value, dataset:{}, style:{}, children:[]});
  }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this[key] = value; }
  querySelector() { return new Element(); }
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose(); }
  async play() { this.playing = true; }
  pause() { this.playing = false; }
  removeAttribute(key) { delete this[key]; }
  input(value, valid = true) {
    this.value = String(value);
    this.valueAsNumber = Number(value);
    this.validity = {valid};
    this.oninput();
  }
  change(value) {
    if (typeof value === 'boolean') this.checked = value;
    else this.value = value;
    return this.onchange();
  }
}

// Exercise the actual form listeners and project picker with delayed JSON responses.
function page(t, {read = () => project(), write, song, history, render, voicebox, setupProduction, compose} = {}) {
  const elements = new Map(), reads = [], writes = [], renders = [], downloads = [];
  function $(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {querySelectorAll:() => [], createElement(type) {
    const node = new Element();
    if (type === 'a') node.click = () => downloads.push(node);
    return node;
  }});
  globalThis.Option = Element;
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.Option; });
  $('form').elements = {namedItem:$};
  $('output').value = 'audio';
  $('seed').value = '-1';
  $('writer-mode').value = 'song';
  const workspaces = ['default', 'book', 'video'].map(id => ({id, name:id.toUpperCase()}));
  const projects = setupProjects({
    setupProduction, compose,
    $, label:key => key, library:() => ({workspaces}), workspaceName:w => w.name,
    changeWorkspace:id => projects.open(id), refreshWriter() {}, active:() => song, stopAudio() {},
    async api(path, data) {
      if (voicebox && (path==='/api/ds/voicebox'||path.startsWith('/api/ds/send?'))) {
        return {json:async()=>voicebox(path,data)};
      }
      if (path.startsWith('/api/sessions?')) {
        const params = new URLSearchParams(path.split('?')[1]);
        return {json:() => history?.(params.get('workspace'), +params.get('offset')) ?? {sessions:[]}};
      }
      if (path.startsWith('/api/ds/render?')) {
        renders.push(data);
        return render(data);
      }
      if (song && path === '/api/sessions/' + song.id) return {json:async () => song};
      assert.ok(path.startsWith('/api/ds/project?workspace='));
      const id = path.split('=')[1];
      if (!data) {
        reads.push(id);
        return {json:() => read(id)};
      }
      writes.push({id, data});
      await write?.(id, data);
      return {json:async () => ({revision:data.revision + 1})};
    },
  });
  return {$, projects, reads, writes, renders, downloads};
}

test('a confirmed handoff uses the current cue and advances the Voicebox revision only on success',async t=>{
  const song={id:'b'.repeat(32),status:'complete',readySeconds:9,song:{workspace:'book',title:'Intro'}};
  const calls=[];
  const {$,projects}=page(t,{song,voicebox(path,data){
    if(!data) return {items:[{id:'studio',name:'Book',revision:3}]};
    calls.push(data);
    return {revision:4};
  }});
  await projects.open('book');
  await $('ds-open').onclick();
  $('ds-first').onclick();$('ds-use').onclick();
  await $('ds-connect').onclick();
  const target=$('ds-target'),option=target.children[1];
  target.selectedOptions=[option];target.change(option.value);
  for(const answer of ['no','yes']){
    const transfer=$('ds-send').onclick();
    $('ds-confirm').returnValue=answer;$('ds-confirm').close();await transfer;
  }
  assert.equal(calls.length,1);
  assert.equal(calls[0].voicebox_revision,3);
  assert.equal(calls[0].project_id,'studio');
  assert.equal(option.dataset.revision,4);
  assert.match($('ds-feedback').textContent,/sent/);
  const removing=$('ds-remove').onclick();
  $('ds-confirm').returnValue='yes';$('ds-confirm').close();await removing;
  await projects.flush();
  assert.equal($('ds-list').children.length,0);
});

test('deep undo, recovery text and reopening a linked take preserve the project and exclude keys',async t=>{
  let hooks,composed;
  const song={id:'b'.repeat(32),status:'complete',song:{workspace:'book',title:'Theme'}};
  const demo={...newCue(project(),'a','Hero'),song:song.id,automation:[[0,-3]]};
  const {$,projects}=page(t,{song,read:()=>project({cues:[demo],selected:'a'}),
    setupProduction(context){ hooks=context; },compose(cue){composed=cue.name;}});
  await projects.open('book');await $('ds-open').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal($('ds-take').textContent,'Theme');
  hooks.mutate(()=>{hooks.current().automation[0][1]=-11;});
  $('ds-undo').onclick();
  assert.equal(hooks.current().automation[0][1],-3);
  $('writer-key').value='private-key';
  await $('ds-copy').onclick();
  assert.ok(!$('ds-recovery').value.includes('private-key'));
  assert.equal(JSON.parse($('ds-recovery').value).cues[0].name,'Hero');
  $('ds-compose').onclick();
  assert.equal(composed,'Hero');
  await projects.flush();
});

test('switching saves composer and writer fields, clears the key and restores defaults for blank drafts', async t => {
  const draft = {caption:'Solo piano', output:'both', 'writer-style':'No drums', 'writer-lyrics':'Verse'};
  const {$, projects, writes} = page(t, {read:id => id === 'book' ? project({draft}) : project()});
  await projects.open('book');
  assert.equal($('ds-name').textContent, 'BOOK');
  assert.equal($('caption').value, 'Solo piano');
  assert.equal($('writer-result').hidden, false);
  $('writer-key').value = 'private-key';
  $('writer-theme').value = 'Passing trains';
  $('songwriter').dispatchEvent(new Event('input'));
  $('lyrics').value = 'Under the station clock';
  $('form').dispatchEvent(new Event('change'));
  $('ds-switch').value = 'video';
  await $('ds-switch').onchange();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 'book');
  const saved = writes[0].data.draft;
  assert.equal(saved['writer-theme'], 'Passing trains');
  assert.equal(saved['writer-lyrics'], 'Verse');
  assert.equal(saved.lyrics, 'Under the station clock');
  assert.equal(Object.hasOwn(saved, 'writer-key'), false);
  assert.ok(!JSON.stringify(writes).includes('private-key'));
  assert.equal(projects.currentId(), 'video');
  assert.equal($('writer-key').value, '');
  assert.equal($('writer-result').hidden, true);
  assert.equal($('writer-lyrics').value, '');
  assert.equal($('lyrics').value, '');
  assert.equal($('output').value, 'audio');
});

test('a failed save keeps the draft and picker on the old project until retry succeeds', async t => {
  let failing = true;
  const {$, projects, reads, writes} = page(t, {write() { if (failing) throw Error('Disk full'); }});
  await projects.open('book');
  $('caption').value = 'Keep this edit';
  projects.capture();
  $('ds-switch').value = 'video';
  await $('ds-switch').onchange();
  assert.deepEqual(reads, ['book']);
  assert.equal(projects.currentId(), 'book');
  assert.equal($('ds-switch').value, 'book');
  assert.equal($('caption').value, 'Keep this edit');
  assert.equal($('ds-saved').dataset.error, 'true');
  assert.equal($('ds-feedback').textContent, 'Disk full');
  assert.equal($('ds-retry').hidden, false);
  assert.equal($('ds-copy').hidden, false);
  failing = false;
  $('ds-retry').onclick();
  await projects.flush();
  assert.deepEqual(writes[1], writes[0]);
  assert.equal($('ds-state').dataset.error, 'false');
  assert.equal($('ds-retry').hidden, true);
  assert.equal($('ds-copy').hidden, true);
  await projects.open('video');
  assert.equal(projects.currentId(), 'video');
  assert.equal(writes.length, 2);
});

test('edits made during a slow switch are flushed to the original project', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const {$, projects, writes} = page(t, {read(id) {
    if (id !== 'video') return project();
    started.resolve();
    return pending.promise;
  }});
  await projects.open('book');
  $('caption').value = 'First edit';
  projects.capture();
  const switching = projects.open('video');
  await started.promise;
  $('caption').value = 'Second edit';
  projects.capture();
  pending.resolve(project({draft:{caption:'Film score'}}));
  await switching;
  assert.deepEqual(writes.map(({id, data}) => [id, data.revision, data.draft.caption]),
    [['book', 0, 'First edit'], ['book', 1, 'Second edit']]);
  assert.equal($('caption').value, 'Film score');
});

test('a late project response cannot replace a newer selection or its draft', async t => {
  const pending = Promise.withResolvers();
  const {$, projects} = page(t, {read:id => id === 'book' ? pending.promise : project({draft:{caption:'Film score'}})});
  const old = projects.open('book');
  assert.equal(await projects.open('video'), true);
  pending.resolve(project({draft:{caption:'Chapter one'}}));
  assert.equal(await old, false);
  assert.equal(projects.currentId(), 'video');
  assert.equal($('ds-switch').value, 'video');
  assert.equal($('caption').value, 'Film score');
});

test('attaching a short take trims the cue and fade, then the timeline can reselect it', async t => {
  const song = {id:'a'.repeat(32), status:'complete', readySeconds:1.1249, song:{workspace:'book', title:'Overture'}};
  const {$, projects, writes} = page(t, {song});
  await projects.open('book');
  $('ds-first').onclick();
  $('ds-use').onclick();
  assert.equal($('ds-export').disabled, false);
  $('ds-add').onclick();
  assert.equal($('ds-export').disabled, true);
  $('ds-timeline').children[1].children[0].onclick();
  assert.equal($('ds-list').children[0]['aria-current'], 'true');
  await projects.flush();
  const {selected, cues} = writes[0].data;
  assert.equal(selected, cues[0].id);
  assert.equal(cues[0].song, song.id);
  assert.equal(cues[0].length, 1.124);
  assert.equal(cues[0].fade, 0.562);
  assert.equal(cues[1].start, 1.124);
  assert.equal(cues[1].song, '');
});

test('reselecting the current project preserves edits and private fields never bump its revision', async t => {
  const {$, projects, reads, writes} = page(t, {read:() => project({draft:{caption:'Piano'}})});
  await projects.open('book');
  $('writer-key').value = 'one-use';
  projects.capture();
  await projects.flush();
  assert.equal(writes.length, 0);
  $('caption').value = 'Piano and cello';
  projects.capture();
  await projects.open('book');
  await projects.flush();
  assert.deepEqual(reads, ['book']);
  assert.equal(writes[0].data.draft.caption, 'Piano and cello');
  assert.equal($('caption').value, 'Piano and cello');
});

test('mixer changes are grouped by gesture and undo keeps the latest composer draft and revision', async t => {
  const {$, projects, writes} = page(t);
  await projects.open('book');
  assert.equal($('ds-protect').checked, true);
  $('ds-music-range').input(-5);
  $('ds-music-range').input(-9.7);
  assert.equal(+$('ds-music').value, -9.7);
  await projects.flush();
  $('caption').value = 'Keep in the draft';
  projects.capture();
  $('ds-undo').onclick();
  assert.equal(+$('ds-music-range').value, 0);
  assert.equal($('ds-undo').disabled, true);
  $('ds-redo').onclick();
  $('ds-protect').change(false);
  $('ds-duck').input(12);
  $('ds-duck').input(25, false);
  $('ds-duck').onblur();
  assert.equal(+$('ds-duck-range').value, 12);
  await projects.flush();
  const saved = writes[1].data;
  assert.equal(saved.revision, 1);
  assert.equal(saved.draft.caption, 'Keep in the draft');
  assert.deepEqual(saved.mix, {music:-9.7, voice:0, sfx:0, master:0, duck:12, protect:false});
  await projects.open('video');
  assert.equal($('ds-undo').disabled, true);
  assert.equal(+$('ds-music').value, 0);
});

test('the picker pages through this workspace and trims length and fade from the source offset', async t => {
  const calls = [];
  const {$, projects, writes} = page(t, {history(workspace, offset) {
    calls.push([workspace, offset]);
    if (!offset) return {sessions:[
      {id:'a', status:'complete', seconds:0}, {id:'b', status:'running', seconds:2},
      {id:'c', status:'complete', seconds:4, workspace:'video'},
    ], more:true};
    return {sessions:[{id:'d', status:'stopped', title:'Chime', seconds:2.5019}], more:false};
  }});
  await projects.open('book');
  await $('ds-open').onclick();
  $('ds-first').onclick();
  assert.equal($('ds-takes').disabled, true);
  await $('ds-more').onclick();
  assert.deepEqual(calls, [['book',0], ['book',3]]);
  assert.deepEqual($('ds-takes').children.map(option => option.value), ['', 'd']);
  $('ds-takes').change('d');
  $('ds-offset').input(1.5);
  $('ds-track').change('voice');
  $('ds-pan').input(-0.4);
  assert.equal($('ds-connect').disabled, true);
  assert.equal($('ds-timeline').children[3].children.length, 1);
  await projects.flush();
  const cue = writes[0].data.cues[0];
  assert.equal(cue.offset, 1.5);
  assert.equal(cue.length, 1.001);
  assert.equal(cue.fade, 0.5005);
  assert.equal(cue.pan, -0.4);
  assert.equal(cue.track, 'voice');
});

test('stems need all audible sources, and muted cues can be auditioned but never sent', async t => {
  const song = {id:'take', status:'complete', readySeconds:60, song:{workspace:'book', title:'Cue'}};
  const {$, projects} = page(t, {song});
  await projects.open('book');
  $('ds-first').onclick();
  $('ds-use').onclick();
  $('ds-stem').change('music');
  $('ds-add').onclick();
  $('ds-track').change('voice');
  assert.equal($('ds-export').disabled, true);
  assert.equal($('ds-bundle').disabled, true);
  $('ds-mute').change(true);
  assert.equal($('ds-export').disabled, false);
  $('ds-stem').change('voice');
  assert.equal($('ds-export').disabled, true);
  assert.equal($('ds-bundle').disabled, false);
  $('ds-use').onclick();
  $('ds-target').change('target');
  $('ds-track').change('music');
  assert.equal($('ds-play').disabled, false);
  assert.equal($('ds-send').disabled, true);
  $('ds-mute').change(false);
  assert.equal($('ds-send').disabled, false);
  $('ds-start').input(0);
  const overlapping = $('ds-timeline').children[1].children;
  assert.notEqual(overlapping[0].style.top, overlapping[1].style.top);
  await projects.flush();
});

test('preview and export share the saved mix, ZIP excludes stem filters, and edits clear peak readings', async t => {
  const song = {id:'take', status:'complete', readySeconds:30, song:{workspace:'book', title:'Cue'}};
  const {$, projects, downloads, renders} = page(t, {song, render:({stem}) => new Response('wav', {
    headers:{'X-DS-Peak-Db':stem ? '-1' : 'silent', 'X-DS-Reduction-Db':'2.45', 'X-DS-Clipped':'17'},
  })});
  await projects.open('book');
  await $('ds-open').onclick();
  $('ds-first').onclick();
  $('ds-track').change('sfx');
  $('ds-use').onclick();
  await $('ds-preview-mix').onclick();
  assert.equal($('ds-audio').playing, true);
  assert.match($('ds-meter').textContent, /silence/);
  $('ds-stem').change('sfx');
  assert.equal($('ds-audition').hidden, true);
  await $('ds-preview-mix').onclick();
  assert.deepEqual(renders, [{revision:1, cue:'', stem:''}, {revision:1, cue:'', stem:'sfx'}]);
  assert.match($('ds-meter').textContent, /peak -1.0 dBFS · reduction 2.5 dB · overload 17/);
  assert.equal($('ds-meter').dataset.alert, 'true');
  await $('ds-export').onclick();
  await $('ds-bundle').onclick();
  assert.equal(downloads[0].href, '/api/ds/soundtrack.wav?workspace=book&revision=1&cue=&stem=sfx');
  assert.equal(downloads[1].href, '/api/ds/tracks.zip?workspace=book&revision=1');
  assert.equal(downloads[1].download, 'BOOK.zip');
  $('ds-master').input(-5);
  assert.equal($('ds-audio').playing, false);
  assert.equal($('ds-meter').textContent, '');
  await projects.flush();
});

test('closing and reopening Projects cannot start a delayed audition', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const song = {id:'take', status:'complete', readySeconds:30, song:{workspace:'book', title:'Opening'}};
  const {$, projects} = page(t, {song, render() { started.resolve(); return pending.promise; }});
  await projects.open('book');
  await $('ds-open').onclick();
  $('ds-first').onclick();
  $('ds-use').onclick();
  $('ds-start').input(1800);
  assert.equal($('ds-preview-mix').disabled, true);
  assert.equal($('ds-download').disabled, false);
  const audition = $('ds-play').onclick();
  await started.promise;
  $('ds-close').onclick();
  await $('ds-open').onclick();
  pending.resolve(new Response('late audio'));
  await audition;
  assert.equal($('ds-audio').src, undefined);
  assert.equal($('ds-play').disabled, false);
});
