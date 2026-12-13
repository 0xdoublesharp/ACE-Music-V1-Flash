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
  assert.deepEqual(song, {id:'a', name:'Opening', brief:'', song:'', start:0, length:30, fade:1, level:0});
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
}

// Exercise the actual form listeners and project picker with delayed JSON responses.
function page(t, {read = () => project(), write, song} = {}) {
  const elements = new Map(), reads = [], writes = [];
  function $(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {querySelectorAll:() => [], createElement:() => new Element()});
  globalThis.Option = Element;
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.Option; });
  $('form').elements = {namedItem:$};
  $('output').value = 'audio';
  $('seed').value = '-1';
  $('writer-mode').value = 'song';
  const workspaces = ['default', 'book', 'video'].map(id => ({id, name:id.toUpperCase()}));
  const projects = setupProjects({
    $, label:key => key, library:() => ({workspaces}), workspaceName:w => w.name,
    changeWorkspace:id => projects.open(id), refreshWriter() {}, active:() => song,
    async api(path, data) {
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
  return {$, projects, reads, writes};
}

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
  $('ds-timeline').children[0].onclick();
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
