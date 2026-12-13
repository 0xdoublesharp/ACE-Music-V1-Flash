const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function stream() {
  let player;
  const messages=[];
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../../web/worklet.js'),'utf8'), {
    sampleRate:48000,
    AudioWorkletProcessor:class { port = {postMessage(data){messages.push(data);}}; },
    registerProcessor(name, Player) { player = new Player(); },
  });
  const send = data => player.port.onmessage({data});
  send({kind:'play', value:true});
  return {
    append(start) { send({kind:'chunk', start, end:start+480, samples:new Float32Array(960).fill(1)}); },
    render() {
      const output=new Float32Array(480);
      player.process([], [[output]]);
      return output;
    },
    player, send, messages,
  };
}

test('live underrun fades to zero and back without skipping frames', () => {
  const audio=stream();
  audio.append(0);
  const first=audio.render();
  assert.equal(first[0],1);
  assert.equal(first[479],0);
  assert.ok(audio.render().every(v=>v===0));
  assert.equal(audio.player.position,480);
  audio.append(480);
  const next=audio.render();
  assert.ok(next[0]>0 && next[0]<.005);
  assert.equal(next[239],1);
  assert.equal(audio.player.position,960);
});

test('adjacent packets already buffered play through at unity gain', () => {
  const audio=stream();
  audio.append(0);
  audio.append(480);
  assert.ok(audio.render().every(v=>v===1));
  assert.equal(audio.render()[0],1);
});

test('only moving playback posts periodic updates, while seeks and transitions notify once', () => {
  const audio=stream();
  const block=[[new Float32Array(128),new Float32Array(128)]];
  function render(count) {
    for(let i=0;i<count;i++) audio.player.process([],block);
    return audio.messages.splice(0).map(message=>[message.state,message.position]);
  }
  assert.deepEqual(render(375),[['buffering',0]]);
  for(let i=0;i<5;i++) audio.append(i*480);
  assert.deepEqual(render(13),[['playing',128],['playing',1664]]);
  audio.send({kind:'play',value:false});
  assert.deepEqual(render(375),[['paused',1664]]);
  audio.send({kind:'seek',position:2016});
  assert.deepEqual(render(375),[['paused',2016]]);
  audio.send({kind:'end'});
  audio.send({kind:'play',value:true});
  assert.deepEqual(render(375),[['playing',2144],['ended',2400]]);
  audio.send({kind:'reset'});
  assert.deepEqual(render(375),[['paused',0]]);
});
