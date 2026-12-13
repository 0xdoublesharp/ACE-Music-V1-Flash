const assert = require('node:assert/strict');
const {test, before} = require('node:test');

let analyzeLyrics, replaceSection;
before(async () => {
  ({analyzeLyrics, replaceSection} = await import('../../web/songcraft.js'));
});

test('ABAB and AABB compare only the requested pairs and name the editor lines', () => {
  const text = '[Verse 1]\nCity lights glow at night\nMy boots keep the beat\nThe railway goes white\nI dance in the street';
  const alternating = analyzeLyrics(text, 'abab');
  assert.equal(alternating.lineCount, 4);
  assert.equal(alternating.rhymePairs, 2);
  assert.deepEqual(alternating.rhymeMisses, []);
  assert.deepEqual(analyzeLyrics(text, 'aabb').rhymeMisses, [3, 5]);
  for (const mode of ['free', 'internal', 'auto']) assert.equal(analyzeLyrics(text, mode).rhymePairs, 0);
});

test('cadence is checked inside each section and ignores markup and empty lines', () => {
  const result = analyzeLyrics('[Verse]\nOne more day\nOff we play\n\nI ride all the way to the end of the line\nWe can shine\n[Hook]\nGo!\nGo!', 'aabb');
  assert.deepEqual(result.cadenceOutliers, [5]);
  assert.equal(result.syllables, 22);
  assert.equal(result.rhymePairs, 3);
  assert.deepEqual(result.rhymeMisses, []);
  assert.equal(analyzeLyrics('[Intro]\n').syllables, null);
});

test('sound hints catch spelling variants and distinguish similar-looking endings', () => {
  const review = analyzeLyrics('Time!\nRhyme?\nGo home\nWatch me roam\nMy heart\nFresh start\nLove\nMove', 'aabb');
  assert.equal(review.rhymePairs, 4);
  assert.deepEqual(review.rhymeMisses, [8]);
});

test('unsupported lyrics keep their editable sections without misleading English metrics', () => {
  const text = '[Verse]\nひかり\n隧道を抜ける\n\n[Hook]\nRun away\nEvery day';
  const review = analyzeLyrics(text, 'aabb');
  assert.equal(review.syllables, null);
  assert.equal(review.rhymePairs, 1);
  assert.equal(review.lineCount, 4);
  assert.deepEqual(review.sections.map(s => s.label), ['Verse', 'Hook']);
  assert.equal(replaceSection(text, review.sections[0], '月の光\n星を見つけた'), text.replace('ひかり\n隧道を抜ける','月の光\n星を見つけた'));
});

test('a rewrite targets one exact section and leaves the rest byte-for-byte intact', () => {
  const text = '[Hook]\r\nTurn the dial\r\nStay a while\r\n\r\n[Verse]\r\nListen now\r\n\r\n[Hook]\r\n  Turn the dial  \r\nStay a while\r\n';
  const selected = analyzeLyrics(text).sections[2];
  assert.equal(selected.text, '[Hook]\r\n  Turn the dial  \r\nStay a while');
  assert.equal(replaceSection(text, selected, '[Hook]\nRoll the tape\nMake it shake'), text.replace('  Turn the dial  \r\nStay a while', '  Roll the tape  \r\nMake it shake'));
  assert.throws(() => replaceSection(text + 'One more line', selected, 'Two\nLines'), /changed/);
  assert.throws(() => replaceSection(text, selected, 'One line'), /line count/);
  assert.throws(() => replaceSection(text, selected, '[Bridge]\nNo'), /line count/);
});

test('untagged stanzas are independently editable, including when the last line has no newline', () => {
  const text = 'Line one\nLine two\n\nHigh tide\nWild ride';
  const sections = analyzeLyrics(text).sections;
  assert.equal(sections.length, 2);
  assert.equal(replaceSection(text, sections[1], 'Deep blue\nJust you'), 'Line one\nLine two\n\nDeep blue\nJust you');
});
