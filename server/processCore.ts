import { CheckError, HEAVY_QUEUE_MAX_MS } from './checks.ts';
import type { RestartSlotOptions, RestartState } from './restartSlot.ts';
import { USER_HEADER } from './userAuth.ts';

/**
 * podcode-core runs run_check's commands (ACH-310, R9b-1) when it owns the "process" family (its front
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
