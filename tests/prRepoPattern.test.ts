import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gitEnv } from './isolate.ts';
import { replaceStandIn, startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-102 (from Kai's ACH-97 review): a PR detail's repo, and anything gh takes, never has a part
// that is exactly '.' or '..'. A leading dot is fine: "org/.github" is a real repo.
// ACH-541 (R14-E3b): the repo pattern's and the gh arguments' vectors run natively
// (podcode-core prs::gh::tests::the_details_repo_owner_name_in_githubs_characters_no_part_exactly_dot_or_dot_dot
// and gh_never_takes_a_dot_or_dot_dot_part_and_a_remote_that_names_one_is_no_github_repo); the route's
// test below runs against the Rust core alone, with a gh stand-in that records what it is asked.

const DOTTED = ['../x', 'x/..', './x', 'x/.', '../..', '..', '.'];

test('GET /api/github/prs/detail on this machine: a dotted repo is 400 before gh is asked', async () => {
  let asked = '';
  const target = await startRust({
    seed: (_home, run) => {
      asked = path.join(run, 'gh-calls.jsonl');
      // gh answers every list with none, and notes each call.
      replaceStandIn(run, 'gh', `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.stdout.write('[]');\n`);
    },
  });
  try {
    const web = target.dir('web');
    execFileSync('git', ['init', '-q'], { cwd: web, env: gitEnv() });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:me/web.git'], { cwd: web, env: gitEnv() });
    await target.api.addProject({ path: web });
    const calls = (): string[][] => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
    const detail = (query: string) => target.http('GET', `/api/github/prs/detail?${query}`);
    for (const repo of DOTTED) {
      const res = await detail(`repo=${encodeURIComponent(repo)}&number=7`);
      assert.equal(res.status, 400, repo);
      assert.match((res.json as { error: string }).error, /Give a repo \(owner\/name\)/);
    }
    // What isDetailRepo refused for not being text (undefined, null, 7, a list), as the route gets them.
    for (const query of ['number=7', 'repo=&number=7', 'repo=7&number=7', 'repo[]=a/b&number=7']) assert.equal((await detail(query)).status, 400, query);
    assert.deepEqual(calls(), [], 'gh was never asked');
    // A well-formed repo goes on as before (here, not a PR the list holds), a ".github" one too.
    for (const repo of ['me/web', 'okikorg/.github']) assert.equal((await detail(`repo=${encodeURIComponent(repo)}&number=7`)).status, 404, repo);
    // The stand-in does record what gh is asked: the list reads the project's repo through it.
    assert.equal((await target.http('GET', '/api/github/prs?refresh=1')).status, 200);
    assert.ok(calls().some(args => args[0] === 'pr' && args[1] === 'list' && args.includes('me/web')), JSON.stringify(calls()));
  } finally {
    await target.stop();
  }
});
