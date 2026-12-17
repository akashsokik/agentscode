// ACH-554: literal produced-output vectors moved to rust/podcode-core/tests/r14_g_o.rs.
// Keep the shared Agent shape and source-wiring checks against their current Rust owners.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('produced is a read-only GET behind the core guards, and git uses the hardened reader', () => {
  const router = source('rust/podcode-core/src/core/router.rs');
  const dispatch = router.slice(router.indexOf('pub async fn dispatch_as('));
  const guard = dispatch.indexOf('refuse(&req, ctx, user)');
  const handler = dispatch.indexOf('self.find(req.method(), &path)');
  assert.ok(guard >= 0 && handler > guard, 'refuse runs before resolving and invoking any core handler');
  const service = source('rust/podcode-core/src/core/dreams.rs');
  assert.match(service, /add\(router, c, Method::GET, "\/api\/agents\/:id\/produced"/);
  const git = service.slice(service.indexOf('impl Git for ProducedGit {'), service.indexOf("/// The service's state"));
  assert.match(git, /crate::work::git::read\(&args, cwd\)/);
  assert.doesNotMatch(source('rust/podcode-core/src/dreams/produced.rs'), /Command::new|\.spawn\(|execFile|gitRun/);
});

test('produced cache invalidation is wired through turn end and the fresh query', () => {
  const glue = source('rust/podcode-core/src/turns/glue.rs');
  assert.match(glue, /fn on_turn_end\([^\n]+\) \{\n\s+host\.produced_invalidate\(id\);/);
  assert.match(source('rust/podcode-core/src/core/turns.rs'), /fn produced_invalidate\([^}]+dreams\.invalidate_produced\(id\)/);
  const service = source('rust/podcode-core/src/core/dreams.rs');
  assert.match(service, /fn invalidate_produced\([^}]+self\.0\.produced\.invalidate\(agent_id\)/);
  assert.match(service, /let fresh = query_is\(&req, "fresh", "1"\);\n\s+ok\(inner\.produced\(param\(&req.params, "id"\), fresh\)/);
});

test('ACH-D100: no plan steps are captured or sent for any agent', () => {
  assert.equal(fs.existsSync(new URL('../server/agents/plan.ts', import.meta.url)), false);
  const types = source('shared/types.ts');
  assert.doesNotMatch(types, /AgentPlan|PlanStep/);
  const agentType = types.slice(types.indexOf('export interface Agent {'), types.indexOf('\n}\n', types.indexOf('export interface Agent {')));
  assert.ok(agentType.length > 100);
  assert.doesNotMatch(agentType, /\bplan\?:/, 'the Agent has no plan field');
  // Engines may describe a Plan tool in transcript text; there is no separate plan hook/state.
  for (const file of ['claude.rs', 'codex.rs', 'agy.rs', 'orcacode.rs', 'lib.rs', 'protocol.rs', 'main.rs']) {
    assert.doesNotMatch(source(`rust/engine-host/src/${file}`), /hooks\.plan|plan\?\(|PlanSteps|\.hook\("plan"/, file);
  }
});
