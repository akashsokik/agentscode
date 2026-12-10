import { CheckError, HEAVY_QUEUE_MAX_MS } from './checks.ts';
import { randomUUID } from 'node:crypto';
import type { RestartSlotOptions, RestartState } from './restartSlot.ts';
import type { MergeIssueOptions, MergeIssueResult } from './mergeIssue.ts';
import type { SandboxOptions, SandboxResult } from './reviewSandbox.ts';
import { USER_HEADER } from './userAuth.ts';

/**
 * podcode-core runs run_check's commands (ACH-310, R9b-1), merge_issue's merges (ACH-406, R9b-2) and
 * review_sandbox's runs (ACH-407, R9b-3), when it owns the "process" family (its front
 * door, and the family switched on or core=rust: rustSwitches.ts familyInRust). This server keeps the
 * tool's entry point (its input, the caller's project scope, one check per folder, who may run npm
 * scripts) and asks the core over its keyed POST /__core/process/run-check, at the front door's URL
 * with the user's key. Once handed over it never runs a check itself: a core that does not answer is
 * an error, not a reason to run the command here.
 */
let core: { url: string; key: string } | null = null;

export function handProcessToRust(to: { url: string; key: string } | null): void {
  core = to;
}

/** Whether podcode-core runs the checks now. */
export function processInRust(): boolean {
  return core !== null;
}

/** How long to wait for an answer: a check's own timeout once it has a heavy-job slot, its time queued for one, and a margin. */
const WAIT_MS = HEAVY_QUEUE_MAX_MS + 6 * 60_000;

export interface RunCheckRequest { ref?: string; count?: number; stat?: boolean; scripts: boolean }
export interface RunCheckResult { command: string; exitCode: number; output: string; note?: string }

/** runCheck, by podcode-core: its result, a CheckError for its refusal, or an Error when it did not answer. */
export async function runCheckInRust(cwd: string, command: string, options: RunCheckRequest): Promise<RunCheckResult> {
  if (!core) throw new Error('PodCode\'s core does not run checks here.');
  let response: Response;
  try {
    response = await fetch(`${core.url}/__core/process/run-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [USER_HEADER]: core.key },
      body: JSON.stringify({ cwd, command, ...options }),
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch (error) {
    throw new Error(`PodCode's core did not run the check: ${(error as Error).message}`);
  }
  const json = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (response.status === 200 && json && typeof json.exitCode === 'number') return json as unknown as RunCheckResult;
  const error = typeof json?.error === 'string' ? json.error : `PodCode's core answered ${response.status}.`;
  if (response.status === 403) throw new CheckError(error);
  throw new Error(error);
}

/**
 * The restart worker's start, by podcode-core (ACH-408) when it owns the "process" family:
 * launchRestartWorker there, over its keyed POST /__core/process/restart-slot/start. The core stages a
 * copy of itself outside the app bundle and launches it detached; the slot's state file stays the
 * same file, read here as before. Its refusals come back word for word; never a worker started here too.
 */
export async function restartSlotInRust(options: RestartSlotOptions): Promise<{ state: RestartState }> {
  if (!core) throw new Error('PodCode\'s core does not start the restart slot here.');
  let response: Response;
  try {
    response = await fetch(`${core.url}/__core/process/restart-slot/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [USER_HEADER]: core.key },
      body: JSON.stringify(options),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`PodCode's core did not start the restart worker: ${(error as Error).message}`);
  }
  const json = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (response.status === 200 && json?.state && typeof json.state === 'object') return { state: json.state as RestartState };
  throw new Error(typeof json?.error === 'string' ? json.error : `PodCode's core answered ${response.status}.`);
}

/** A merge whose end the core never said: main may or may not have moved (ACH-406). */
export class MergeOutcomeUnknown extends Error {}

/** How often to ask how a merge stands, and how long the core may go unheard before this stops asking. */
export const MERGE_TIMING = { pollMs: 2_000, lostMs: 10 * 60_000 };

async function corePost(route: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
  if (!core) throw new Error('PodCode\'s core does not run this here.');
  const response = await fetch(`${core.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [USER_HEADER]: core.key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, json: await response.json().catch(() => null) as Record<string, unknown> | null };
}

/**
 * mergeIssue, by podcode-core (ACH-406) when it owns the "process" family: start the merge, then ask how
 * it stands until it is done. The core starts a merge once per issue and SHA (a running or merged one is
 * that one), so an answer lost on the way is followed by a status query, and a start asked again never
 * merges twice. Its result, or mergeIssue's refusal word for word. Never a merge here as well.
 */
export async function mergeIssueInRust(options: MergeIssueOptions, timing = MERGE_TIMING): Promise<MergeIssueResult> {
  if (!core) throw new Error('PodCode\'s core does not merge here.');
  const named = { repo: options.repo, sha: options.sha, issueKey: options.issueKey ?? null };
  const start = () => corePost('/__core/process/merge/start', { ...named, branch: options.branch }).catch(() => null);
  let heard = Date.now();
  let answer = await start();
  for (;;) {
    if (answer) {
      const { status, json } = answer;
      if (status !== 200) throw new Error(typeof json?.error === 'string' ? json.error : `PodCode's core answered ${status}.`);
      heard = Date.now();
      if (json?.state === 'merged') return json.result as MergeIssueResult;
      if (json?.state === 'failed') throw new Error(String(json.error));
      // Not known there: the start never arrived, or the core started afresh. Starting is safe.
      if (json?.state === 'unknown') {
        answer = await start();
        continue;
      }
    } else if (Date.now() - heard > timing.lostMs) {
      throw new MergeOutcomeUnknown(`PodCode's core has not answered for ${Math.round(timing.lostMs / 60_000)} minutes, so whether ${options.branch} merged is unknown. Look at main before merging it again.`);
    }
    await new Promise(resolve => setTimeout(resolve, timing.pollMs));
    answer = await corePost('/__core/process/merge/status', named).catch(() => null);
  }
}

/** How often to ask how a sandbox run stands, and how long the core may go unheard before this stops asking. */
export const SANDBOX_TIMING = { pollMs: 2_000, lostMs: 10 * 60_000 };

/**
 * reviewSandbox, by podcode-core (ACH-407) when it owns the "process" family: start the run under an id
 * made here, then ask how it stands until it is done. A start asked again with that id is that run, so
 * an answer lost on the way is followed by a status query and never a second run; a core that started
 * afresh knows no such run, and it is started again (a sandbox never changes the repository). The core
 * runs the default checks onto local main, as review_sandbox asks; anything else is not sent to it.
 * Its result, or reviewSandbox's refusal word for word. Never a sandbox here as well.
 */
export async function reviewSandboxInRust(options: SandboxOptions, timing = SANDBOX_TIMING): Promise<SandboxResult> {
  if (!core) throw new Error('PodCode\'s core does not run review sandboxes here.');
  if (options.base !== undefined || options.nodeModules !== undefined || options.checks !== undefined || options.mutations !== undefined || options.tmpRoot !== undefined || options.env !== undefined) {
    throw new Error('PodCode\'s core runs a review sandbox with its default checks onto main only.');
  }
  const runId = randomUUID();
  const start = () => corePost('/__core/process/sandbox/start', { runId, repo: options.repo, sha: options.sha }).catch(() => null);
  let heard = Date.now();
  let answer = await start();
  for (;;) {
    if (answer) {
      const { status, json } = answer;
      if (status !== 200) throw new Error(typeof json?.error === 'string' ? json.error : `PodCode's core answered ${status}.`);
      heard = Date.now();
      if (json?.state === 'done') return json.result as SandboxResult;
      if (json?.state === 'failed') throw new Error(String(json.error));
      // Not known there: the start never arrived, or the core started afresh. Starting is safe.
      if (json?.state === 'unknown') {
        answer = await start();
        continue;
      }
    } else if (Date.now() - heard > timing.lostMs) {
      throw new Error(`PodCode's core has not answered for ${Math.round(timing.lostMs / 60_000)} minutes, so the review sandbox's result is unknown. Run review_sandbox again.`);
    }
    await new Promise(resolve => setTimeout(resolve, timing.pollMs));
    answer = await corePost('/__core/process/sandbox/status', { runId }).catch(() => null);
  }
}
