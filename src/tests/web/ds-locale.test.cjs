const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../web/ds-locale.js'), 'utf8');
const {languages, labels, dsText} = vm.runInNewContext(
  source.replace('export function dsText', 'function dsText') + '\n({ languages, labels, dsText })',
);

test('all project, soundtrack and writing controls have text in each supported language', () => {
  assert.deepEqual([...languages], ['en','zh','ja','ko','es','fr','pt-BR','ru','ar','hi']);
  const keys = ('projects project new projectName create close kind music video audiobook podcast notes ' +
    'cues add cue name start length fade level brief compose use play remove export send connect save saving ' +
    'saved draft discard noTake empty loading sent copy refresh writerMode song instrumental rewrite analyze ' +
    'lines syllables rhythm rhyme review preview download cancel delete confirmDelete confirmCue confirmSend ' +
    'hosted writeStyle localWarning draftChanged retry unavailable choose unassigned linked chooseProject ' +
    'dictate speechModel record voiceLimit voiceMissing micAccess micDenied transcribing memoryNeeded freeMemory loadOnDraft ' +
    'writerMissing autoWriter reviewDraft filled timeline undo redo mix previous saveFailed mixer voice sfx master duck protect track offset pan mute ' +
    'previewMix fullMix bundle stem peak reduction overload silence musicOnly selectTake moreTakes').split(' ');
  for (const key of keys) assert.ok(Object.hasOwn(labels, key), key);
  for (const [key, row] of Object.entries(labels)) {
    assert.equal(row.length, languages.length, key);
    for (const [index, language] of languages.entries()) {
      assert.ok(row[index]?.trim(), language + '/' + key);
      assert.equal(dsText(language, key), row[index]);
      if (row[0].includes('Voicebox DS')) assert.match(row[index], /Voicebox DS/);
    }
  }
});

test('each mixer specifies the export format, units and peak thresholds', () => {
  for (const language of languages) {
    assert.match(dsText(language, 'bundle'), /[（(]ZIP[)）]/, language);
    assert.match(dsText(language, 'duck'), /[（(]dB[)）]/, language);
    assert.match(dsText(language, 'offset'), /[（(]s[)）]/, language);
    assert.match(dsText(language, 'protect'), /−1 dBFS/, language);
    assert.match(dsText(language, 'overload'), /0 dBFS/, language);
    assert.match(dsText(language, 'musicOnly'), /Voicebox DS/, language);
  }
});

test('unknown languages fall back to English and unknown labels are safe', () => {
  assert.equal(dsText('de','compose'), 'Compose for cue');
  assert.equal(dsText('pt-BR','save'), 'Salvar');
  assert.equal(dsText('ja','constructor'), 'constructor');
  assert.equal(dsText('ar','unknown'), 'unknown');
});
