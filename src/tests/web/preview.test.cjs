// Replay stream arrivals against a virtual clock, without an audio device.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.resolve(__dirname, '../../web', name), 'utf8');
const app = read('app.js');
const player = read('player.js').replace(/^export /gm, '');

function preview() {
  const ctx = vm.createContext({
    epoch: 1, windowDecoded: false, starts: 0,
    player: {frontier: 4.48, requested: false, async toggle(){ctx.starts++;}},
    setTimeout(callback,ms) { ctx.timer = {callback,ms}; return 1; },
    clearTimeout() { ctx.timer = null; },
  });
  vm.runInContext(player + '\n' + app.slice(app.indexOf('let autoplay=false'),app.indexOf('function showAudio(')) +
    'autoplay=true;',ctx);
  return ctx;
}

test('preview headroom scales with measured window time and stays bounded', () => {
  const {previewDelay} = preview();
  assert.equal(previewDelay(20.48,10),0);
  assert.equal(previewDelay(20.48,undefined),4000);
  assert.equal(previewDelay(20.48,200),10240);
  assert.ok(previewDelay(20.48,24)>previewDelay(20.48,18));
});

test('a slow stream buffers the first full window and avoids both late arrivals', () => {
  const ctx = preview();
  const song = {mix:'preview',progress:{musicStart:1.7}};
  ctx.queuePreview(1,song,{elapsed:19.4},true);
  assert.equal(ctx.timer,undefined);
  ctx.windowDecoded = true;
  ctx.queuePreview(1,song,{elapsed:26.8},false);
  assert.equal(ctx.timer,undefined);
  ctx.player.frontier = 20.48;
  ctx.queuePreview(1,song,{elapsed:26.8},true);
  assert.equal(ctx.starts,0);
  const playbackStart = 26.8 + ctx.timer.ms / 1000;
  assert.ok(playbackStart + 20.48 > 47.9);
  assert.ok(playbackStart + 40.96 > 69.7);
  ctx.timer.callback();
  assert.equal(ctx.starts,1);
});

test('retained audio, saved tracks and early completion bypass extra headroom', () => {
  for (const [mix,retained] of [['track',false],['preview',true]]) {
    const ctx=preview();
    ctx.queuePreview(1,{mix},{retained},false);
    assert.equal(ctx.starts,1);
  }
  const ctx=preview();
  ctx.windowDecoded=true;
  ctx.player.frontier=20.48;
  const song={mix:'preview',progress:{musicStart:3}};
  ctx.queuePreview(1,song,{elapsed:25},true);
  assert.ok(ctx.timer);
  ctx.startPreview(1);
  assert.equal(ctx.timer,null);
  assert.equal(ctx.starts,1);
});
