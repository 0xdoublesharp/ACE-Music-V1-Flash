// Discovery only ranks models. Loading is deferred until the user asks for a draft.
export function writerRank(provider, entry) {
  const name = [entry.key,entry.id,entry.variant].join(" ");
  if (!entry.available || /translate|translation|embed|rerank|whisper|stable.diffusion/i.test(name)) return -1;
  const qwen = /qwen[-_. ]?4(?!\d)/i.test(name);
  const bits = Number(entry.bits) || Number(name.match(/(?:@q?|[-_.]q)(\d+)(?:bit|_|\b)/i)?.[1]) || 0;
  return (qwen ? 1e6 : 0) + (provider==="LM Studio" ? 1e5 : 0)
    + Math.min(1e4, (entry.size_bytes || 0) / 2**30) + Math.min(32,bits) + (entry.loaded ? 0.01 : 0);
}

// Keep UTF-16 offsets into the original text so replacements preserve the
// composer's headings, indentation, blank lines and line endings verbatim.
function sectionsOf(text) {
  const sections = [];
  let section;
  let number = 0;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const line = match[0].trim();
    number++;
    if (!line) {
      if (!section?.heading) section = undefined;
      continue;
    }
    const heading = /^\[([^\[\]]+)\]$/.exec(line);
    if (heading || !section) {
      section = {heading:heading?.[1].trim(), start:match.index, lines:[]};
      if (heading) continue;
    }
    if (!section.lines.length) sections.push(section);
    const start = match.index + match[0].indexOf(line);
    section.lines.push({number, start, line});
    section.end = start + line.length;
  }
  return sections;
}

// English spelling only approximates pronunciation. Leave counts unknown
// for writing systems and numbers the heuristic cannot interpret.
function meter(line) {
  if (/[\p{L}\p{N}]/u.test(line.replace(/[a-z]/gi, ''))) return null;
  const words = line.toLowerCase().replace(/['’]/g,'').match(/[a-z]+/g);
  if (!words) return null;
  const count = words.reduce((sum, word) => {
    const base = word.replace(/([^aeiouy])e(?:s)?$/, (suffix, consonant) =>
      consonant === 'l' && /[^aeiouy]les?$/.test(word) ? suffix : consonant);
    return sum + Math.max(1, base.match(/[aeiouy]+/g)?.length || 0);
  }, 0);
  return {count, end: words.at(-1)};
}

function rhymeSound(word) {
  // Group common alternatives before comparing the final vowel and coda.
  if (/^(?:love|above|dove|glove|shove)$/.test(word)) return 'uv';
  if (/^(?:move|groove|prove)$/.test(word)) return 'oov';
  if (/heart$/.test(word)) return 'art';
  if (/^(?:tune|june|soon|moon|noon|spoon)$/.test(word)) return 'oon';
  if (/^(?:you|blue|true|do|two|who|through)$/.test(word)) return 'oo';
  if (/^(?:be|me|we|he|she|free|see|sea)$/.test(word)) return 'ee';
  if (/^(?:i|my|by|why|fly|cry|sky|try)$/.test(word)) return 'ai';
  const sound = word.replace(/ai(?=[nlt]$)/, 'ay')
    .replace(/(?:igh|ie)$/, 'ai')
    .replace(/igh(?=t$)/, 'ai')
    .replace(/[iy]([^aeiouy])e$/, 'ai$1')
    .replace(/o([^aeiouy])e$/, 'oa$1')
    .replace(/(?:ee|ea)(?=[^aeiouy]*$)/, 'ee')
    .replace(/(?:ay|ey)$/, 'ay')
    .replace(/a([^aeiouy])e$/, 'ay$1');
  return sound.match(/[aeiouy]+[^aeiouy]*$/)?.[0] || sound;
}

// Only test a rhyme when the author asks for a specific end-rhyme pattern.
// Number lines as the editor does, including blank lines and section labels.
export function analyzeLyrics(text, rhyme='auto') {
  const sections = sectionsOf(text);
  const result = {
    sections:[], lineCount:0, syllables:0, rhymePairs:0, rhymeMisses:[], cadenceOutliers:[],
  };
  const pairs = rhyme === 'aabb' ? [[0,1],[2,3]] : rhyme === 'abab' ? [[0,2],[1,3]] : [];
  for (const {heading, start, end, lines} of sections) {
    result.sections.push({label:heading || String(result.sections.length + 1), start, end, text:text.slice(start,end)});
    result.lineCount += lines.length;
    const scans = lines.map(({line}) => meter(line));
    if (scans.includes(null)) {
      result.syllables = null;
      continue;
    }
    const lengths = scans.map(scan => scan.count).sort((a,b) => a-b);
    if (result.syllables !== null) result.syllables += lengths.reduce((sum,n) => sum+n, 0);
    if (lengths.length >= 3) {
      const median = (lengths[Math.floor((lengths.length-1)/2)] + lengths[Math.floor(lengths.length/2)])/2;
      scans.forEach(({count}, i) => {
        if (Math.abs(count-median) >= Math.max(3, median*0.4)) result.cadenceOutliers.push(lines[i].number);
      });
    }
    for (let i=0; i<lines.length; i+=4) {
      for (const [a,b] of pairs) {
        if (i+b >= lines.length) continue;
        result.rhymePairs++;
        if (rhymeSound(scans[i+a].end) !== rhymeSound(scans[i+b].end)) {
          result.rhymeMisses.push(lines[i+b].number);
        }
      }
    }
  }
  if (!result.lineCount) result.syllables = null;
  return result;
}

export function replaceSection(text, selected, replacement) {
  const section = sectionsOf(text).find(s => s.start === selected?.start && s.end === selected.end);
  if (!section || text.slice(section.start,section.end) !== selected.text) {
    throw new Error('The selected lyrics changed during drafting. Select the section again.');
  }
  const lines = replacement.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (section.heading && lines[0] === '['+section.heading+']') lines.shift();
  if (lines.length !== section.lines.length || lines.some(line => /^\[.*\]$/.test(line))) {
    throw new Error('The rewrite changed the section or line count. Your lyrics were kept.');
  }
  let result = '', cursor = 0;
  section.lines.forEach(({start, line}, i) => {
    result += text.slice(cursor,start) + lines[i];
    cursor = start + line.length;
  });
  return result + text.slice(cursor);
}
