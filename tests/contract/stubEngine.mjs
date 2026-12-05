#!/usr/bin/env node
// The engine stand-in for contract runs (ACH-256). The harness (tests/contract/target.ts) puts a
// `claude`, `codex`, `orcacode` and `agy` first on the server's PATH, each running this with its
// name, so the server under test can never start a real engine CLI: no login, no network, no model.
// A `gh` runs it too, and is refused, so no route reaches GitHub.
//
// It answers what a server asks of an engine at start-up, quickly:
//   --version                     a version line (config.ts versionOf)
//   --help                        a help text; orcacode's lists --add-dir (config.ts helpListsAddDir)
//   codex debug models            an empty catalog (models.ts)
//   agy models                    no models
//   orcacode --list-providers --json, --list-models [--json], --provider X --list-models --json: none
// Anything else (a turn, the Claude SDK's stream-json session, usage, a dream) is refused at once
// with exit 1, so the server sees an engine that failed rather than one that hangs. Turn-driving
// fakes are later slices' work (the Level-1 and Level-2 engines in docs/rust-migration).
//
//   PODCODE_STUB_LOG  a file to append one JSON line per call: { name, args }
import fs from 'node:fs';

const [name, ...args] = process.argv.slice(2);
// gh (and any non-engine name): refused outright, so no route ever reaches GitHub from a contract run.
const ENGINES = new Set(['claude', 'codex', 'orcacode', 'agy']);
if (process.env.PODCODE_STUB_LOG) {
  try { fs.appendFileSync(process.env.PODCODE_STUB_LOG, `${JSON.stringify({ name, args })}\n`); } catch { /* logging is best effort */ }
}
const has = flag => args.includes(flag);
if (!ENGINES.has(name)) {
  process.stderr.write(`PodCode contract stub: \`${name}\` is not available in contract tests (ACH-256).\n`);
  process.exit(1);
}
const say = text => { process.stdout.write(text.endsWith('\n') ? text : `${text}\n`); process.exit(0); };

if (has('--version') || has('-v') && args.length === 1) say(`0.0.0 (PodCode contract stub for ${name})`);
if (has('--help') || has('-h')) {
  say([`Usage: ${name} [options]`, '', 'PodCode contract stub (ACH-256): answers start-up probes only.', '', 'Options:',
    ...(name === 'orcacode' ? ['  --add-dir <dir>     another directory to work in'] : []),
    '  --version           print the version'].join('\n'));
}
if (name === 'codex' && args[0] === 'debug' && args[1] === 'models') say(JSON.stringify({ models: [] }));
if (name === 'agy' && args[0] === 'models') say('');
if (name === 'orcacode' && has('--list-providers')) say(JSON.stringify({ providers: [] }));
if (name === 'orcacode' && has('--list-models')) say(has('--json') ? JSON.stringify({ models: [] }) : '');

process.stderr.write(`PodCode contract stub: \`${name} ${args.join(' ')}\` is not available in contract tests (ACH-256).\n`);
process.exit(1);
