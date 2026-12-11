/**
 * The contract normaliser (ACH-260, Rust migration R0c; design in docs/rust-migration/inputs/tests.md
 * c.4). Two servers that behave the same still answer with different ids, times, paths and ports. This
 * turns one answer into a form that is the same wherever and whenever it was produced, so a golden
 * trace recorded from the TS server can be compared with any later run, the Rust server's included.
 *
 * One Normaliser per trace: an id keeps its label (`<id:1>`, `<id:2>`, ...) for the whole trace, so a
 * response that names an agent created three steps earlier still matches. The rules, in order:
 *
 * - **Volatile keys** that depend on the machine or on timing, not on behaviour: `models` (engine
 *   discovery), `platform`, `avatar` (a look picked at random for a new agent). Each becomes a fixed marker.
 * - **Timestamps**: `ts`, `at`, any key ending in `At` or `Until`, `expires`: a number or an ISO date becomes `<ts>`.
 * - **Builds and versions**: `version`, `build`, `buildId`, `commit` become `<build>` (also the
 *   `build` event's `id`). The SuperAgent view's version (`a1b2c3d4:17` under `version`, `from`, `to`;
 *   ACH-257) becomes `<version>`: its run id is random and its count depends on how publishes batch.
 * - **Ids**: a random-looking string (a UUID, 8 or more hex digits with an optional short prefix, a
 *   long token) under `id`, a key ending in `Id`, or in a list under a key ending in `Ids`, and any UUID
 *   or terminal id (`term_` and 12 hex) inside any string, become `<id:N>`, numbered by first
 *   appearance (object keys walked in sorted order); an id already labelled is labelled the same inside any later string (a route, a
 *   message). Ids people chose (`ACH-D7`, an issue key `WEB-1`) stay as they are.
 * - **Secrets**: 64 hex digits (the user key, session tokens) become `<secret>`.
 * - **Paths and ports**: the run's folders become `$DATA`, `$FILES`, `$HOME`, `$RUN` (longest first,
 *   with and without /private), this checkout `$REPO`, and the server's port `$PORT`.
 * - **Order**: object keys are sorted. Lists the server keeps in no meaningful order (`agents`,
 *   `projects`, `channels`, `machines`, `terminals`) are sorted by a stable field before ids are
 *   numbered, so the numbering does not depend on insertion order.
 */
import fs from 'node:fs';
import path from 'node:path';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TERMINAL_ID = /\bterm_[0-9a-f]{12}\b/g;
const SECRET = /\b[0-9a-f]{64}\b/g;
/** A word that may be an id seen earlier in the trace. */
const ID_TOKEN = /[A-Za-z0-9_-]{8,}/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TIME_KEY = /^(ts|at|expires)$|At$|Until$/;
/** An id that was made at random (a UUID, hex with an optional short prefix, a long token); ids people chose (ACH-D7, WEB-1) stay. */
const RANDOM_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:[a-z]{1,8}[-_])?[0-9a-f]{8,}|[A-Za-z0-9_-]{24,})$/i;
const BUILD_KEYS = new Set(['version', 'build', 'buildId', 'commit']);
/** The SuperAgent view's version (ACH-257, shared/superPatch.ts): this server run's id and a count, as under `version`, `from` and `to`. */
const SUPER_VERSION = /^[0-9a-f]{8}:\d+$/;
const SUPER_VERSION_KEYS = new Set(['version', 'from', 'to']);
/** Keys whose value depends on the machine or on timing, never on the server's behaviour. */
export const VOLATILE_KEYS: Record<string, string> = { models: '<models>', platform: '<platform>', avatar: '<look>' };
/** Lists in no meaningful order, and the field to sort each by first. */
const REORDERABLE: Record<string, string[]> = {
  agents: ['name', 'id'],
  projects: ['name', 'path', 'id'],
  channels: ['name', 'id'],
  machines: ['name', 'id'],
  terminals: ['projectId', 'cwd', 'id'],
};

export interface NormaliseContext {
  /** Literal path roots to replace at segment boundaries, as [text, placeholder]; longest first. */
  replace?: [string, string][];
  /** Ports to write as $PORT. */
  ports?: number[];
  /** Volatile keys to keep as they are: a seeded home's looks are stored, so they are not random. */
  keep?: string[];
}

/** The run's folders as placeholders: the data folder, test files, HOME and the run itself, with and without /private. */
export function runPlaceholders(run: { root: string; home: string; data: string }, repo: string): [string, string][] {
  const pairs: [string, string][] = [
    [path.join(run.root, 'files'), '$FILES'],
    [run.data, '$DATA'],
    [run.home, '$HOME'],
    [run.root, '$RUN'],
    [repo, '$REPO'],
  ];
  const all: [string, string][] = [];
  for (const [text, placeholder] of pairs) {
    if (!text) continue;
    all.push([text, placeholder]);
    let real = text;
    try { real = fs.realpathSync(text); } catch { /* not made yet */ }
    if (real !== text) all.push([real, placeholder]);
    // macOS: /var is /private/var; a path may come back in either form.
    if (text.startsWith('/private/')) all.push([text.slice('/private'.length), placeholder]);
    else if (text.startsWith('/var/') || text.startsWith('/tmp/')) all.push([`/private${text}`, placeholder]);
  }
  return all;
}

/** Replace a literal root, preserving longer path segments such as /workspace beside /work. */
export function replacePathRoot(text: string, literal: string, placeholder: string): string {
  if (!literal) return text;
  return text.replaceAll(literal, (match, offset: number, source: string) => {
    const next = source[offset + match.length];
    return next === undefined || /[/\\\s"'`]/.test(next) ? placeholder : match;
  });
}

export class Normaliser {
  private ids = new Map<string, string>();
  private replace: [string, string][];
  private ports: number[];
  private volatile: Record<string, string>;

  constructor(context: NormaliseContext = {}) {
    this.replace = [...(context.replace ?? [])].sort((a, b) => b[0].length - a[0].length);
    this.ports = context.ports ?? [];
    this.volatile = Object.fromEntries(Object.entries(VOLATILE_KEYS).filter(([key]) => !context.keep?.includes(key)));
  }

  /** The label for an id, the same every time within this normaliser. */
  id(raw: string): string {
    let label = this.ids.get(raw);
    if (!label) {
      label = `<id:${this.ids.size + 1}>`;
      this.ids.set(raw, label);
    }
    return label;
  }

  /**
   * A normalised copy of `value`. Walked twice: the first walk numbers every id, the second labels an
   * id met before the field that defines it (a patch's `order` sorts before its `upsert`). Labels are
   * the same either way, since the second walk meets the ids in the same order.
   */
  normalise(value: unknown): unknown {
    const sorted = sortLists(value);
    this.walk(sorted, undefined);
    return this.walk(sorted, undefined);
  }

  string(text: string): string {
    let out = text;
    for (const [literal, placeholder] of this.replace) out = replacePathRoot(out, literal, placeholder);
    for (const port of this.ports) out = out.replace(new RegExp(`(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}\\b`, 'g'), '$1:$PORT');
    out = out.replace(SECRET, '<secret>');
    out = out.replace(UUID, id => this.id(id.toLowerCase()));
    out = out.replace(TERMINAL_ID, id => this.id(id));
    // An id the trace has already seen in a body (an issue's `a77535f8`), now inside a route or a message.
    if (this.ids.size) out = out.replace(ID_TOKEN, token => this.ids.get(token.toLowerCase()) ?? token);
    return out;
  }

  private walk(value: unknown, key: string | undefined): unknown {
    if (key !== undefined && Object.hasOwn(this.volatile, key) && value !== undefined && value !== null) return this.volatile[key];
    if (key !== undefined && TIME_KEY.test(key) && (typeof value === 'number' || (typeof value === 'string' && ISO_DATE.test(value)))) return '<ts>';
    if (key !== undefined && SUPER_VERSION_KEYS.has(key) && typeof value === 'string' && SUPER_VERSION.test(value)) return '<version>';
    if (key !== undefined && BUILD_KEYS.has(key) && typeof value === 'string') return '<build>';
    if (typeof value === 'string') {
      if (key !== undefined && (key === 'id' || /Id$/.test(key)) && RANDOM_ID.test(value)) return this.id(value.toLowerCase());
      return this.string(value);
    }
    if (Array.isArray(value)) {
      if (key !== undefined && /Ids$/.test(key)) return value.map(item => (typeof item === 'string' && RANDOM_ID.test(item) ? this.id(item.toLowerCase()) : this.walk(item, undefined)));
      return value.map(item => this.walk(item, undefined));
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(value).sort()) out[k] = this.walk((value as Record<string, unknown>)[k], k);
      return out;
    }
    return value;
  }
}

/** The `build` event's id is a build id, whatever key it sits under. */
export function normaliseEvent(normaliser: Normaliser, event: unknown): unknown {
  const e = event as { type?: string; id?: unknown };
  if (e && e.type === 'build') return { type: 'build', id: e.id === null ? null : '<build>' };
  return normaliser.normalise(event);
}

/** A deep copy with the reorderable lists sorted by their stable fields (before any id is numbered). */
function sortLists(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map(item => sortLists(item));
    const fields = key ? REORDERABLE[key] : undefined;
    if (!fields || !items.every(item => item && typeof item === 'object')) return items;
    const sortKey = (item: unknown) => fields.map(f => String((item as Record<string, unknown>)[f] ?? '')).join('\u0000');
    return [...items].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sortLists(v, k);
    return out;
  }
  return value;
}

/** Where two normalised values differ, as JSON paths: `$.steps[3].res.body.agents[0].status: "idle" != "working"`. */
export function differences(expected: unknown, actual: unknown, at = '$', out: string[] = [], limit = 25): string[] {
  if (out.length >= limit) return out;
  if (Object.is(expected, actual)) return out;
  const show = (v: unknown) => (v === undefined ? 'undefined' : JSON.stringify(v)?.slice(0, 160));
  if (Array.isArray(expected) && Array.isArray(actual)) {
    for (let i = 0; i < Math.max(expected.length, actual.length); i++) differences(expected[i], actual[i], `${at}[${i}]`, out, limit);
    return out;
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object' && !Array.isArray(expected) && !Array.isArray(actual)) {
    for (const k of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
      differences((expected as Record<string, unknown>)[k], (actual as Record<string, unknown>)[k], `${at}.${k}`, out, limit);
    }
    return out;
  }
  out.push(`${at}: expected ${show(expected)}, got ${show(actual)}`);
  return out;
}
