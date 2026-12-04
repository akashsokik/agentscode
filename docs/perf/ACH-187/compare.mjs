// ACH-187: compares two capture.mjs files, mark by mark: the still glyphs, and the set of distinct
// animated frames. Each `--resample=<file>` adds the frames another capture of the first build saw
// (a mark sampled alone and longer), so the first build's set is every frame it was seen to show.
//   node docs/perf/ACH-187/compare.mjs <before.json> <after.json> [--resample=<before-more.json> ...]
import fs from 'node:fs';

const [beforePath, afterPath, ...options] = process.argv.slice(2);
const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const before = load(beforePath), after = load(afterPath);
const more = options.filter(o => o.startsWith('--resample=')).map(o => load(o.slice(11)).marks);
const rects = before.marks.every((m, i) => m.rect === after.marks[i]?.rect);
const still = before.marks.filter((m, i) => m.still === after.marks[i]?.still).length;
const stable = [...before.marks, ...after.marks].every(m => m.still === m.stillAgain);
let same = rects && still === before.marks.length && stable && !before.errors.length && !after.errors.length;
console.log(`marks ${before.marks.length}; same places ${rects}; still glyphs identical ${still}/${before.marks.length} (each captured twice, steady ${stable}); page errors ${before.errors.length + after.errors.length}`);
after.marks.forEach((m, i) => {
  if (!m.frames) return;
  const b = new Set([...(before.marks[i].frames ?? []), ...more.flatMap(marks => marks[i]?.frames ?? [])]);
  const a = new Set(m.frames);
  const equal = b.size === a.size && [...a].every(f => b.has(f));
  if (!equal) same = false;
  console.log(`  #${i} ${m.where.slice(0, 16).padEnd(16)} at ${m.rect}: ${b.size} / ${a.size} distinct frames, ${equal ? 'the same set' : `DIFFERENT (${[...a].filter(f => b.has(f)).length} in common)`}`);
});
console.log(same ? 'SAME' : 'DIFFERENT');
process.exitCode = same ? 0 : 1;
