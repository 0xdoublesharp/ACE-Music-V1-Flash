// Exercise workbench startup without a native webview or model processes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source=fs.readFileSync(path.resolve(__dirname,'../../web/app.js'),'utf8');
const startup=source.slice(source.indexOf('try {\n  const info=await connectToModel()'),source.indexOf('// Download format:'));
const session='a'.repeat(32);

async function boot({libraryError,projectError}={}) {
  const calls=[], errors=[], live=[{hidden:false},{hidden:false}], readiness={};
  const ctx=vm.createContext({
    player:{}, workspace:'book', collections:{}, URLSearchParams,
    window:{location:{search:'?session='+session}},
    document:{querySelectorAll(selector){assert.equal(selector,'[data-ds-live]');return live;}},
    $:()=>readiness, t:key=>key, error:message=>errors.push(message),
    async connectToModel(){return {mode:'live',readiness:'warming'};},
    showModelReadiness(){},setMetadata(){},waitForModel(){calls.push('warmup');},
    async loadLibrary(){calls.push('library');if(libraryError) throw libraryError;},
    showCollections(){ctx.workspace=ctx.collections.workspaces[0].id;},
    projects:{async open(id){calls.push('project '+id);if(projectError) throw projectError;}},
    loadHistory(){calls.push('history '+ctx.workspace);},
    async selectSong(id,autoplay){calls.push([id,autoplay]);},
  });
  await vm.runInContext('(async()=>{'+startup+'})()',ctx);
  assert.equal(readiness.textContent,undefined);
  return {calls, errors, live};
}

test('a proxy without a library starts polling and opens the linked song without autoplay',async()=>{
  const {calls,errors,live}=await boot({libraryError:{status:404,message:'unavailable'}});
  assert.deepEqual(calls,['warmup','library','history default',[session,false]]);
  assert.ok(live.every(item=>item.hidden));
  assert.deepEqual(errors,[]);
});

test('a local project error preserves the selected workspace and does not mask model readiness',async()=>{
  const {calls,errors,live}=await boot({projectError:new Error('invalid project')});
  assert.deepEqual(calls,['warmup','library','project book','history book',[session,false]]);
  assert.ok(live.every(item=>!item.hidden));
  assert.deepEqual(errors,['invalid project']);
});

test('a failed local library load reports the error and still restores history',async()=>{
  const {calls,errors}=await boot({libraryError:{status:500,message:'invalid library'}});
  assert.deepEqual(calls,['warmup','library','history default',[session,false]]);
  assert.deepEqual(errors,['invalid library']);
});

test('a slow selection cannot take playback back from a newer song',async()=>{
  const opened=[], first=Promise.withResolvers();
  const ctx=vm.createContext({
    active:null, autoplay:false, cancelAutoplay(){ctx.autoplay=false;},
    player:{async initialize(){}}, secureAudioNotice(){}, error:assert.fail,
    async api(path){return {json:()=>path.endsWith('/first')?first.promise:{id:'second'}};},
    openVersion(version){opened.push([version.id,ctx.autoplay]);ctx.active=version;},
  });
  vm.runInContext(source.slice(source.indexOf('let selection=0'),source.indexOf('// The song before')),ctx);
  const old=ctx.selectSong('first',true);
  await ctx.selectSong('second',false);
  first.resolve({id:'first'});
  await old;
  await ctx.selectSong('second',false);
  assert.deepEqual(opened,[['second',false]]);
});
