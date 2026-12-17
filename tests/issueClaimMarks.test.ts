import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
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
  claimHover(issue: Pick<SuperIssue, 'claim' | 'status' | 'review' | 'activity'>, name: string, now: number, reviewerName?: string): { who: string; note: string } | null;
  blockedNote(count: number): string;
  claimWords(issue: Pick<SuperIssue, 'claim'>, name: string, now: number): string | null;
  blockedWords(blockers: readonly Pick<SuperIssue, 'key'>[]): string | null;
  openBlockers(issues: readonly SuperIssue[], issue: Pick<SuperIssue, 'id'>): SuperIssue[];
};
const { blockedNote, blockedWords, claimHover, claimSince, claimWords, openBlockers } = claims;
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
  const reviewing = issue('3', 'in_review', {
    agentId: 'dev', claim: { agentId: 'dev', claimedAt: NOW - 12 * MIN, leaseUntil: NOW + 18 * MIN },
    review: { agentId: 'kai', claimedAt: NOW - 4 * MIN, leaseUntil: NOW + 26 * MIN },
  });
  assert.deepEqual(claimHover(reviewing, 'Ada', NOW, 'Kai'), {
    who: 'Ada claimed it 12m ago', note: 'Kai is reviewing, since 4m ago.',
  });
  assert.deepEqual(claimHover({ ...reviewing, review: undefined }, 'Ada', NOW), {
    who: 'Ada claimed it 12m ago', note: 'Waiting for a reviewer.',
  });
  const passed = { ...reviewing, review: { ...reviewing.review!, verdict: 'passed' as const }, activity: [{ at: NOW - MIN, by: { kind: 'agent' as const, id: 'kai' }, kind: 'comment' as const, text: 'Review passed: clean' }] };
  const passedAt = new Date(NOW - MIN).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  assert.deepEqual(claimHover(passed, 'Ada', NOW, 'Kai'), {
    who: 'Ada claimed it 12m ago', note: `Passed by Kai at ${passedAt}; waiting to merge.`,
  });
  assert.deepEqual(claimHover(passed, 'Ada', NOW, undefined), {
    who: 'Ada claimed it 12m ago', note: `Passed by the reviewer at ${passedAt}; waiting to merge.`,
  });
  const legacyPassed = { ...passed, activity: [] };
  assert.equal(claimHover(legacyPassed, 'Ada', NOW, 'Kai')?.note, 'Passed by Kai; waiting to merge.', 'legacy or missing review timestamps stay useful');
  assert.deepEqual(claimHover({ ...claimed, status: 'in_review' }, 'Gus', NOW + 28 * MIN), { who: 'Gus claimed it 40m ago', note: 'Waiting for a reviewer.' });
  assert.equal(claimHover(assigned, 'Ivy', NOW), null);
  // Past its lease the owner is mid-turn (PodCode frees a claim only between turns): it renews, with no past time.
  assert.deepEqual(claimHover({ ...claimed, claim: { ...claimed.claim!, leaseUntil: NOW - MIN } }, 'Lux', NOW), { who: 'Lux claimed it 12m ago', note: 'The claim renews while Lux works on it.' });
  // The words a row's label carries.
  assert.equal(claimWords(claimed, 'Lux', NOW), 'claimed by Lux 12m ago');
  assert.equal(claimWords(assigned, 'Ivy', NOW), null);
  assert.equal(blockedWords([{ key: 'ACH-140' }, { key: 'ACH-141' }]), 'blocked by ACH-140, ACH-141');
  assert.equal(blockedWords([]), null);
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
  // Rust owns ready-issue filtering; the UI still re-exports its shared rule.
  const native = read('rust/podcode-core/src/superstore/issues.rs');
  // The ready list keeps only issues with no open blocker; `issues` is a slice or a borrow of the
  // list, as the function around it holds it (a borrow before ACH-279's shared snapshot).
  assert.match(native, /filter\(\|i\| open_blockers\(&?issues, i\)\.is_empty\(\)\)/);
  assert.match(fs.readFileSync(new URL('../web/issues/issueClaims.ts', import.meta.url), 'utf8'), /import \{ openBlockers \} from '\.\.\/\.\.\/shared\/issues\.ts';\n[\s\S]*export \{ openBlockers \};/);
  assert.deepEqual(sharedBlockers(issues, target).map(b => b.key), ['ACH-11', 'ACH-12']);
  assert.equal(blockedNote(1), 'Ready once it is done or canceled.');
  assert.equal(blockedNote(2), 'Ready once these are done or canceled.');
});

test('the rows draw both marks as approved; the card\'s marks open their hovers by keyboard, the row says them in its label', () => {
  const card = read('web/issues/IssueInbox.tsx');
  const row = read('web/panes/SuperPanel.tsx');
  for (const [name, source] of [['IssueCard', card], ['IssueItem', row]] as const) {
    assert.match(source, /const blockers = openBlockers\(all \?\? \[\], issue\);/, `${name}: the shared rule`);
    // The Blocked mark is the Relations glyph, never a status mark (ACH-D99).
    const blocked = /data-mark="blocked"[^>]*>([\s\S]*?)<\/span>/.exec(source)?.[1] ?? '';
    assert.match(blocked, /<Route className="size-3" strokeWidth=\{1\.75\} \/>/, `${name}: Route glyph`);
    assert.doesNotMatch(blocked, /StatusIcon|StatusMark|Circle/, `${name}: not a status mark`);
    // Both labels say who holds it, since when, and what blocks it (claimWords, blockedWords).
    assert.match(source, /claimWords\(issue, claimer\.name, now\)/, `${name}: claim words`);
    const label = /label=\{`\$\{issue\.key\} \$\{ISSUE_STATUS_LABEL\[issue\.status\]\}: [^\n]*/.exec(source)?.[0] ?? '';
    assert.ok(label.includes('${claimText ? `, ${claimText}` : ') && label.includes('${blockText ? `, ${blockText}` : \'\'}'), `${name}: in its label`);
  }
  // The card: "Blocked" beside the status word; the claimer's avatar, name and "· 12m" in the assignee
  // spot, the time in the fixed slot (ACH-D193).
  assert.match(card, /<Route className="size-3" strokeWidth=\{1\.75\} \/>Blocked/);
  assert.match(card, /show\('assignee'\) && since && claimer \? \([\s\S]{0,400}<WhoAvatar name=\{claimer\.name\} agentId=\{claimer\.id\} className="size-3\.5" \/>[\s\S]{0,120}\{claimer\.name\}[\s\S]{0,120}text-content\/35">·<\/span><span className=\{`\$\{TIME_SLOT\} tabular-nums text-content\/35`\}>\{since\}/);
  // Its marks take keyboard focus and name their hover card (the shared flat card, ACH-D58), which lists
  // each open blocker's key and title.
  for (const mark of ['blocked', 'claim']) {
    const card_ = mark === 'claim' ? 'claimCard' : 'blockCard';
    assert.match(card, new RegExp(`\\{\\.\\.\\.${card_}\\.chipEvents\\} tabIndex=\\{0\\} aria-describedby=\\{${card_}\\.open \\? ${card_}\\.cardId : undefined\\} data-mark="${mark}"`), `card ${mark}: focusable`);
  }
  assert.match(card, /<HoverCard id=\{claimCard\.cardId\}[\s\S]{0,900}\{hover\.who\}[\s\S]{0,300}\{hover\.note\}/);
  assert.match(card, /<HoverCard id=\{blockCard\.cardId\}[\s\S]{0,400}Blocked by[\s\S]{0,200}blockers\.map\(b => [\s\S]{0,400}\{b\.key\}[\s\S]{0,200}\{b\.title\}/);
  // A direct assignment, as today: the avatar and name, no time.
  assert.match(card, /: show\('assignee'\) && who \? \(\s*<span className="ml-auto flex min-w-0 items-center gap-1">\s*<WhoAvatar name=\{who\} agentId=\{issue\.forUser \? undefined : issue\.agentId\} className="size-3\.5" \/>\s*<span className="truncate">\{who\}<\/span>\s*<\/span>/);
  // The one-line row: the marks sit inside its button and its actions take their place on hover and focus,
  // so they are plain marks and the words are in its label (aria-label and tooltip); no focusable span in a
  // button, and no hover card that could never open.
  assert.match(row, /\{blockText \? <span data-mark="blocked" className="flex"><Route className="size-3" strokeWidth=\{1\.75\} \/><\/span> : null\}/);
  assert.match(row, /\{claimText && claimer \? <span data-mark="claim" className="flex"><AgentAvatar agent=\{claimer\} animate=\{false\} className="size-3\.5" \/><\/span>\s*: agent \? <AgentAvatar agent=\{agent\}/);
  assert.doesNotMatch(row, /HoverCard|useHoverCard|tabIndex=\{0\} aria-describedby/);
  assert.match(read('web/ui/PanelList.tsx'), /<button[\s\S]{0,2500}\{!two && meta \? <span[\s\S]{0,200}group-hover\/row:hidden[\s\S]{0,200}<\/button>/, 'the row\'s meta is inside its button and gives way to its actions');
  // No new component: the marks are made inline from the existing parts.
  assert.equal(fs.existsSync(new URL('../web/issues/ClaimMark.tsx', import.meta.url)), false);
  assert.doesNotMatch(card + row, /function (ClaimMark|BlockedMark)\b/);
});
