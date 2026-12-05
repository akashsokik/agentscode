// ACH-274: keep the Rust evidence classifiers and stop words tied to the TS source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('server/dream.ts', 'utf8');
const names = ['CORRECTION_START', 'CORRECTION_ANYWHERE', 'PREFERENCE', 'APPROVAL', 'DOUBT', 'OPEN_QUESTION'];
const patterns = Object.fromEntries(names.map(name => {
  const line = source.split('\n').find(line => line.startsWith(`const ${name} =`));
  assert.ok(line, `Missing TS pattern ${name}`);
  const regex = vm.runInNewContext(`${line}\n${name}`, {}, { timeout: 1000 });
  return [name, regex.source];
}));
const words = ['COMMON', 'GENERIC'].flatMap(name => {
  const declaration = source.match(new RegExp(`^const ${name} = new Set\\(\\[[\\s\\S]*?\\]\\);`, 'm'))?.[0];
  assert.ok(declaration, `Missing TS word list ${name}`);
  const values = vm.runInNewContext(`${declaration}\nArray.from(${name})`, {}, { timeout: 1000 });
  assert.ok(Array.isArray(values) && values.every(word => typeof word === 'string'), `Invalid ${name} list`);
  return values;
});
const files = [
  ['rust/podcode-core/src/dreams/dream-patterns.json', `${JSON.stringify(patterns, null, 2)}\n`],
  ['rust/podcode-core/src/dreams/common-words.txt', `${words.join(' ')}\n`],
];
for (const [file, expected] of files) {
  if (process.argv.includes('--check')) {
    assert.equal(fs.readFileSync(file, 'utf8'), expected, `${file} differs from server/dream.ts; regenerate the oracle and port the change`);
  } else {
    fs.writeFileSync(file, expected);
  }
}
