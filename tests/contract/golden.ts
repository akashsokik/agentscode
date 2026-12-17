/**
 * Golden traces (ACH-260, Rust migration R0c; design in docs/rust-migration/inputs/tests.md c.4).
 *
 * A trace is what a scenario saw, step by step: each HTTP request with its status, the headers that are
 * part of the contract, and its body; and any value the scenario chose to note (a socket's frames, a
 * file). Every step is normalised (normalise.ts), so a trace from one run matches a trace from another
 * when the server behaved the same.
 *
 *   PODCODE_CONTRACT_RECORD=1   writes each trace to tests/contract/golden/<name>.json. Only from the
 *                               TS server (PODCODE_CONTRACT_TARGET=ts): it is the reference.
 *   otherwise                   compares the trace with its golden and fails on the first differences,
 *                               listed as JSON paths.
 *
 * They were recorded from the TypeScript server, whose recorder retired at R14 (ACH-579); review a
 * change like code. The
 * scenarios' own assertions still say what is right; a golden says nothing changed shape.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { differences, Normaliser, normaliseEvent } from './normalise.ts';
import { start, targetKind, type HttpResult, type StartOptions, type Target } from './target.ts';

export const RECORD = process.env.PODCODE_CONTRACT_RECORD === '1';
export const GOLDEN_DIR = path.join(import.meta.dirname, 'golden');
/** The response headers that are part of the contract; the rest (date, etag, keep-alive) are not. */
const CONTRACT_HEADERS = ['content-type', 'cache-control', 'www-authenticate', 'content-security-policy', 'x-content-type-options', 'referrer-policy', 'location'];

export class Trace {
  readonly steps: unknown[] = [];
  readonly normaliser: Normaliser;
  private t: Target;
  readonly name: string;

  constructor(t: Target, name: string, keep: string[] = []) {
    this.t = t;
    this.name = name;
    this.normaliser = new Normaliser({ replace: t.placeholders(), ports: [Number(new URL(t.base).port)], keep });
  }

  /** A request through the target, recorded as a step. */
  async http(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<HttpResult> {
    const result = await this.t.http(method, route, body, headers);
    const raw = Buffer.isBuffer(body) || body instanceof Uint8Array;
    const picked: Record<string, string> = {};
    for (const name of CONTRACT_HEADERS) {
      const value = result.headers.get(name);
      if (value !== null) picked[name] = value;
    }
    this.steps.push({
      http: {
        req: { method, route: this.normaliser.string(route), ...(body === undefined ? {} : { body: raw ? `<${(body as Uint8Array).length} bytes>` : this.normaliser.normalise(body) }) },
        res: { status: result.status, headers: this.normaliser.normalise(picked), body: result.json !== undefined ? this.normaliser.normalise(result.json) : this.normaliser.string(result.text) },
      },
    });
    return result;
  }

  /** A value worth pinning, as a step under `label`. */
  note(label: string, value: unknown): void {
    this.steps.push({ [label]: this.normaliser.normalise(value) });
  }

  /** Socket frames, as a step under `label`. */
  frames(label: string, frames: unknown[]): void {
    this.steps.push({ [label]: frames.map(frame => normaliseEvent(this.normaliser, frame)) });
  }

  get file(): string {
    return path.join(GOLDEN_DIR, `${this.name}.json`);
  }

  /** Records the trace, or compares it with its golden. */
  check(): void {
    const actual = JSON.parse(JSON.stringify({ trace: this.name, steps: this.steps })) as { steps: unknown[] };
    if (RECORD) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${JSON.stringify(actual, null, 1)}\n`);
      return;
    }
    if (!fs.existsSync(this.file)) assert.fail(`No golden for ${this.name}: the goldens are frozen TypeScript recordings (R14).`);
    const expected = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    const diff = differences(expected, actual);
    if (diff.length) {
      assert.fail(`${this.name} differs from tests/contract/golden/${this.name}.json:\n  ${diff.join('\n  ')}\nIf the change is meant, review it and record a new independent fixture explicitly (the TypeScript recorder retired at R14).`);
    }
  }
}

/**
 * Starts a target, runs a scenario against it with a trace, records or checks the trace, and stops.
 * `keep`: volatile keys (normalise.ts VOLATILE_KEYS) the trace keeps as they are.
 */
export async function traced(name: string, scenario: (trace: Trace, t: Target) => Promise<void>, options: StartOptions & { keep?: string[] } = {}): Promise<void> {
  if (RECORD) throw new Error('Goldens are frozen TypeScript recordings: the TypeScript target retired at R14 (ACH-579), so recording is archival. Review a change and record a new independent fixture explicitly.');
  const t = await start(options);
  try {
    const trace = new Trace(t, name, options.keep);
    await scenario(trace, t);
    trace.check();
  } finally {
    await t.stop();
  }
}
