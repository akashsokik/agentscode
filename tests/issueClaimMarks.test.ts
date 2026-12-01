import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { openBlockers as serverBlockers } from '../server/superAgent.ts';
import { openBlockers as sharedBlockers } from '../shared/issues.ts';
import type { SuperIssue } from '../shared/types.ts';
import { fileURLToPath } from 'node:url';

// web/issues/issueClaims.ts takes relativeTime from web/format.ts, which pulls in .tsx: load it as the
// avatar tests load web modules, through vite.
const { createServer } = await import('vite');
const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
});
// Typed here, not with typeof import(): that would pull web/format.ts's .tsx into the tests' tsconfig.
const claims = await vite.ssrLoadModule('/web/issues/issueClaims.ts') as {
  claimSince(issue: Pick<SuperIssue, 'claim'>, now: number): string | null;
  claimHover(issue: Pick<SuperIssue, 'claim' | 'status'>, name: string, now: number): { who: string; note: string } | null;
  blockedNote(count: number): string;
  openBlockers(issues: readonly SuperIssue[], issue: Pick<SuperIssue, 'id'>): SuperIssue[];
};
const { blockedNote, claimHover, claimSince, openBlockers } = claims;
test.after(() => vite.close());

// ACH-131 (ACH-D167): the claim and Blocked marks on the issue rows, as the approved demo (292fc34)
// drew them: the claimer's avatar and name with a muted time since the claim, the Relations glyph
// with "Blocked", and the two hovers. A direct assignment stays as it was, with no time.

const NOW = Date.UTC(2026, 11, 1, 10, 0);
const MIN = 60_000;
const issue = (id: string, status: SuperIssue['status'], extra: Partial<SuperIssue> = {}): SuperIssue => ({
  id, key: `ACH-${id}`, title: `Issue ${id}`, text: '', projectId: null, status, priority: 'none', labels: [], relations: [],
  order: 0, createdAt: NOW, updatedAt: NOW, by: 'super', ...extra,
}) as SuperIssue;
const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the claim mark carries the time since the claim; a direct assignment has none', () => {
  const claimed = issue('1', 'in_progress', { agentId: 'lux', claim: { agentId: 'lux', claimedAt: NOW - 12 * MIN, leaseUntil: NOW + 18 * MIN } });
  assert.equal(claimSince(claimed, NOW), '12m');
  const assigned = issue('2', 'in_progress', { agentId: 'ivy', delegationId: 'd1' });
  assert.equal(claimSince(assigned, NOW), null, 'the SuperAgent\'s direct assignment: no claim, no time');
  // The hover: who and when, then the lease; in review, the claim holds until the review is done.
  const live = claimHover(claimed, 'Lux', NOW)!;
  assert.equal(live.who, 'Lux claimed it 12m ago');
  assert.match(live.note, /^The claim lasts until \S.* and renews while Lux works on it\.$/);
  assert.deepEqual(claimHover({ ...claimed, status: 'in_review' }, 'Gus', NOW + 28 * MIN), { who: 'Gus claimed it 40m ago', note: 'Submitted for review. The claim holds until the review is done.' });
  assert.equal(claimHover(assigned, 'Ivy', NOW), null);
});

test('Blocked lists only the open issues that block this one, by the server\'s own rule', () => {
  const target = issue('10', 'todo');
  const issues = [
    target,
    issue('11', 'in_progress', { relations: [{ type: 'blocks', issueId: '10' }] }),
    issue('12', 'todo', { relations: [{ type: 'blocks', issueId: '10' }] }),
    issue('13', 'done', { relations: [{ type: 'blocks', issueId: '10' }] }),
    issue('14', 'canceled', { relations: [{ type: 'blocks', issueId: '10' }] }),
    issue('15', 'todo', { relations: [{ type: 'related', issueId: '10' }] }),
    issue('16', 'todo', { relations: [{ type: 'blocks', issueId: '99' }] }),
  ];
  assert.deepEqual(openBlockers(issues, target).map(b => b.key), ['ACH-11', 'ACH-12'], 'done, canceled, related and elsewhere do not block');
  // The target's own "blocks" points the other way: it blocks them, they do not block it.
  assert.deepEqual(openBlockers(issues, issues[1]), []);
  // A blocker that is gone counts as cleared.
  assert.deepEqual(openBlockers([target], target), []);
  // One rule: the server's ready issues use shared/'s function, and the Issues view re-exports it.
  assert.equal(serverBlockers, sharedBlockers);
  assert.match(fs.readFileSync(new URL('../web/issues/issueClaims.ts', import.meta.url), 'utf8'), /import \{ openBlockers \} from '\.\.\/\.\.\/shared\/issues\.ts';\n[\s\S]*export \{ openBlockers \};/);
  assert.deepEqual(sharedBlockers(issues, target).map(b => b.key), ['ACH-11', 'ACH-12']);
  assert.equal(blockedNote(1), 'Ready once it is done or canceled.');
  assert.equal(blockedNote(2), 'Ready once these are done or canceled.');
});

test('the rows draw both marks as approved: the card and the one-line row, with the shared hover card', () => {
  const card = read('web/issues/IssueInbox.tsx');
  const row = read('web/panes/SuperPanel.tsx');
  for (const [name, source] of [['IssueCard', card], ['IssueItem', row]] as const) {
    assert.match(source, /const blockers = openBlockers\(all \?\? \[\], issue\);/, `${name}: the shared rule`);
    assert.match(source, /claimHover\(issue, claimer\.name, now\)/, `${name}: the shared hover words`);
    // The Blocked mark is the Relations glyph, never a status mark (ACH-D99).
    const blocked = /data-mark="blocked"[^>]*>([\s\S]*?)<\/span>/.exec(source)?.[1] ?? '';
    assert.match(blocked, /<Route className="size-3" strokeWidth=\{1\.75\} \/>/, `${name}: Route glyph`);
    assert.doesNotMatch(blocked, /StatusIcon|StatusMark|Circle/, `${name}: not a status mark`);
    // The hovers are the shared flat card (ACH-D58); the Blocked one lists each open blocker's key and title.
    assert.match(source, /<HoverCard id=\{claimCard\.cardId\}/);
    assert.match(source, /blockers\.map\(b => [\s\S]{0,400}\{b\.key\}[\s\S]{0,200}\{b\.title\}/, `${name}: blockers' keys and titles`);
  }
  // The card: "Blocked" beside the status word; the claimer's avatar, name and "· 12m" in the assignee spot.
  assert.match(card, /<Route className="size-3" strokeWidth=\{1\.75\} \/>Blocked/);
  assert.match(card, /show\('assignee'\) && since && claimer \? \([\s\S]{0,400}<WhoAvatar name=\{claimer\.name\} agentId=\{claimer\.id\} className="size-3\.5" \/>[\s\S]{0,120}\{claimer\.name\}[\s\S]{0,120}text-content\/35">· \{since\}/);
  // A direct assignment, as today: the avatar and name, no time.
  assert.match(card, /: show\('assignee'\) && who \? \(\s*<span className="ml-auto flex min-w-0 items-center gap-1">\s*<WhoAvatar name=\{who\} agentId=\{issue\.forUser \? undefined : issue\.agentId\} className="size-3\.5" \/>\s*<span className="truncate">\{who\}<\/span>\s*<\/span>/);
  // The one-line row: the claimer's avatar alone, else the assignee as today.
  assert.match(row, /\{hover && claimer \? <span ref=\{setClaimAt\}[^>]*data-mark="claim"[^>]*><AgentAvatar agent=\{claimer\} animate=\{false\} className="size-3\.5" \/><\/span>\s*: agent \? <AgentAvatar agent=\{agent\}/);
  // No new component: the marks are made inline from the existing parts.
  assert.equal(fs.existsSync(new URL('../web/issues/ClaimMark.tsx', import.meta.url)), false);
  assert.doesNotMatch(card + row, /function (ClaimMark|BlockedMark)\b/);
});
