// Run the settings form against the launch and service replies it edits.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');
const settings = source.slice(source.indexOf('const LAUNCH_SWITCHES='), source.indexOf('function runtimeFacts()'));

function context() {
  const fields = new Map();
  return vm.createContext({
    document: {
      querySelector: () => ({ value: 'manual' }),
      querySelectorAll: () => [],
    },
    $(key) {
      if (!fields.has(key)) fields.set(key, { value: '', addEventListener() {} });
      return fields.get(key);
    },
  });
}

test('manual edits preserve hidden choices without saving environment overrides', () => {
  const page = context();
  page.launch = {
    recommended: { runtime: 'vllm', low_vram: false },
    applied: { low_vram: true },
    saved: { mode: 'manual', with_drafter: false, compile_audio: true, kv_cache_memory_bytes: 2 ** 30 },
  };
  vm.runInContext(settings + '\nlaunchPlan=launch; fillLaunch(savedChoices(launch));', page);
  page.$('launch-loop-depth').value = '2';
  const save = () => vm.runInContext('launchChoices()', page);
  assert.equal(save().with_drafter, false);
  assert.equal(save().compile_audio, true);
  assert.equal(save().low_vram, false);
  assert.equal(save().kv_cache_memory_bytes, 2 ** 30);
  page.$('launch-kv_cache_mib').value = '';
  assert.equal('kv_cache_memory_bytes' in save(), false);
  page.document.querySelector = () => ({ value: 'auto' });
  assert.deepEqual(Object.keys(save()).sort(), ['loop_depth', 'mode']);
});

test('CLI vLLM budgets take precedence and warn only when the value changed', () => {
  const page = context();
  vm.runInContext(settings, page);
  const launch = {
    saved: { mode: 'manual', gpu_memory_utilization: 0.5, kv_cache_memory_bytes: 2 ** 30 },
    applied: {},
  };
  const actual = page.appliedChoices(launch, {
    'gpu-memory-utilization': '0.50',
    'kv-cache-memory-bytes': String(2 ** 29),
  });
  assert.equal(actual.kv_cache_memory_bytes, 2 ** 29);
  assert.deepEqual(Array.from(page.overriddenChoices(launch, actual)), ['kv_cache_memory_bytes']);
});

const launcher = fs.readFileSync(path.resolve(__dirname, '../../desktop/launcher/launcher.js'), 'utf8');

function macSetup(bits, packed, full = false) {
  const page = context();
  page.onboarding = {
    recommended: { runtime: 'mlx', precision: 'int4', staged: false },
    settings: { mlx_bits: bits, launch: { mode: 'manual', staged: true } },
  };
  page.inspection = {
    exists: true, complete: true, drafter: true, decoder: true, dit: true,
    precisions: full ? ['bf16'] : [], mlx: packed,
  };
  page.fact = page.note = () => {};
  page.t = key => key;
  page.$('models-status').replaceChildren = page.$('models-notes').replaceChildren = () => {};
  page.$('models').value = '/models';
  const section = (start, end) => launcher.slice(launcher.indexOf(start), launcher.indexOf(end));
  vm.runInContext([
    section('const MLX_BITS', '// ---- the rail'),
    section('const choicesOf', 'async function inspect()'),
    section('const downloadRequest', '// Sizes as people'),
    section('function launchChoices()', "document.querySelectorAll('[data-go]')"),
    'this.request = downloadRequest',
  ].join('\n'), page);
  const selected = page.initialChoices();
  page.document.querySelector = query => ({
    value: query.includes('precision') ? selected.precision : String(selected.staged),
  });
  page.showModels();
  return page;
}

test('MLX setup checks and downloads the exact width saved by the workbench', () => {
  for (const [bits, precision] of [[4, 'int4'], [8, 'int8'], [16, 'bf16'], [null, 'int4'], [7, 'int4']]) {
    for (const packed of [['int4'], ['int8'], []]) {
      const page = macSetup(bits, packed);
      assert.equal(page.$('begin').disabled, !packed.includes(precision));
      assert.equal(page.request().precision, precision);
      assert.equal(page.launchChoices().staged, true);
      assert.equal('precision' in page.launchChoices(), false);
    }
    assert.equal(macSetup(bits, [], true).$('begin').disabled, false);
  }
});
