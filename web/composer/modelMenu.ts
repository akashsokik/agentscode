/**
 * What the composer's ModelPicker lists. Pure, so it is tested directly. The layout follows
 * MonoCode's ModelPicker: a menu with Reasoning, Service Tier and Model rows, each opening a
 * submenu; the model submenu has MonoCode's rail, one tab per engine (ACH-154): another engine's
 * model switches the agent to that engine at its next turn.
 */
import { ALL_ENGINES, ENGINE_LABELS, type Agent, type AgentPatch, type EngineInfo, type EngineKind, type EngineModels, type ModelOption } from '../../shared/types.ts';
import { engineProblem, serviceTiers, splitOrcacodeModel } from '../../shared/engines.ts';
import { REMOTE_SUPER_FIELDS } from '../../shared/remote.ts';

/** An effort level as MonoCode names it: "xhigh" is Extra High, the rest are capitalised. */
export function effortName(value: string): string {
  if (value === 'xhigh') return 'Extra High';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** The efforts the agent's model supports, else every effort the engine knows. */
export function effortOptions(agent: Pick<Agent, 'model'>, models: EngineModels | undefined): string[] {
  const model = models?.models.find(m => m.value === agent.model);
  return model?.efforts.length ? model.efforts : models?.efforts ?? [];
}

/** The effort in force: the agent's own pick, else the CLI's default, else ''. */
export function effectiveEffort(agent: Pick<Agent, 'effort'>, models: EngineModels | undefined): string {
  return agent.effort || models?.defaultEffort || '';
}

/** An engine's model count for Settings > Engines: "1 model", "12 models" (ACH-152). */
export function modelCount(n: number): string {
  return `${n} ${n === 1 ? 'model' : 'models'}`;
}

/** The effort row's name: Reasoning, for every engine. */
export function effortRowLabel(_engine: EngineKind): string {
  return 'Reasoning';
}

/** The menu's rows, in order: Reasoning (when the model has levels), Service Tier (when it has tiers), Model. */
export type Entry = 'effort' | 'tier' | 'model';

export function menuEntries(agent: Pick<Agent, 'model' | 'effort' | 'serviceTier'>, models: EngineModels | undefined): Entry[] {
  const entries: Entry[] = [];
  if (hasEffortRow(agent, models)) entries.push('effort');
  if (serviceTiers(agent, models).length || agent.serviceTier) entries.push('tier');
  entries.push('model');
  return entries;
}

export interface TierRow {
  /** '' is Standard. */
  value: string;
  label: string;
  hint?: string;
}

/** The Service Tier submenu: Standard, then each tier the model offers (and the agent's own, if the model dropped it). */
export function tierRows(agent: Pick<Agent, 'model' | 'serviceTier'>, models: EngineModels | undefined): TierRow[] {
  const tiers = serviceTiers(agent, models);
  const rows: TierRow[] = [{ value: '', label: 'Standard' }, ...tiers.map(t => ({ value: t.id, label: t.name, hint: t.description }))];
  if (agent.serviceTier && !tiers.some(t => t.id === agent.serviceTier)) rows.push({ value: agent.serviceTier, label: agent.serviceTier });
  return rows;
}

/** The tier in force, by name: Standard unless the agent picked one. */
export function tierName(agent: Pick<Agent, 'model' | 'serviceTier'>, models: EngineModels | undefined): string {
  if (!agent.serviceTier) return 'Standard';
  return serviceTiers(agent, models).find(t => t.id === agent.serviceTier)?.name ?? agent.serviceTier;
}

export interface ModelGroup {
  /** The provider id models carry before `::` (OrcaCode), e.g. "openrouter". */
  id: string;
  label: string;
}

/** A model's group id: its provider, from `provider::model`. */
export function groupOf(model: Pick<ModelOption, 'value'>): string | null {
  return splitOrcacodeModel(model.value).provider;
}

/** The providers the engine's models come from, in the order they are listed. With two or more, each row names its provider. */
export function modelGroups(models: EngineModels | undefined): ModelGroup[] {
  const groups: ModelGroup[] = [];
  for (const model of models?.models ?? []) {
    const id = groupOf(model);
    if (id && !groups.some(g => g.id === id)) groups.push({ id, label: model.group ?? id });
  }
  return groups;
}

/** One tab of the model flyout's engine rail (ACH-154). */
export interface EngineTab {
  engine: EngineKind;
  label: string;
  /** The agent's own engine: its models change the model, as always. */
  current: boolean;
  /** Why the agent cannot switch to it, as plain text; null when it can (or it is the current one). */
  refusal: string | null;
}

/** The rail: every engine in ENGINES order, the agent's own marked current, each with why it cannot be picked, if so. */
export function engineTabs(agent: Pick<Agent, 'engine' | 'role' | 'name' | 'projectIds' | 'machine'>, engines: Partial<Record<EngineKind, EngineInfo>> | null | undefined): EngineTab[] {
  return ALL_ENGINES.map(engine => ({ engine, label: ENGINE_LABELS[engine], current: engine === agent.engine, refusal: engine === agent.engine ? null : switchRefusal(agent, engine, engines) }));
}

/**
 * Why the agent cannot switch to this engine, by the server's own checks (ACH-155): a paired machine's
 * SuperAgent takes only model, effort and tier from here (REMOTE_SUPER_FIELDS, ACH-160); the SuperAgent
 * never runs on Antigravity; the engine must be installed and usable (engineProblem, with the agent's folders).
 * An engine the machine has not reported yet (a paired machine before it first connects) is not called
 * missing: the server checks it when the model is picked.
 */
export function switchRefusal(agent: Pick<Agent, 'role' | 'name' | 'projectIds' | 'machine'>, engine: EngineKind, engines: Partial<Record<EngineKind, EngineInfo>> | null | undefined): string | null {
  const label = ENGINE_LABELS[engine];
  if (agent.role === 'super' && agent.machine && !REMOTE_SUPER_FIELDS.includes('engine')) return 'The SuperAgent\'s engine cannot be changed from another machine.';
  if (agent.role === 'super' && engine === 'antigravity') return 'The SuperAgent cannot run on Antigravity.';
  const info = engines?.[engine];
  if (!info) return null;
  if (!info.available) return `${label} is not installed, so ${agent.name} cannot switch to it. Install it, then its models show here.`;
  const problem = engineProblem(engine, info, agent.projectIds === null || agent.projectIds.length > 1);
  return problem ? `${problem} Until then, ${agent.name} cannot switch to it.` : null;
}

/** Mid-turn, another engine's model cannot be picked: the server refuses a switch then (ACH-155). */
export function midTurn(agent: Pick<Agent, 'status'>): boolean {
  return agent.status === 'working' || agent.status === 'waiting';
}

/** Under another engine's models while the agent works: why they cannot be picked now. */
export function midTurnNote(name: string): string {
  return `${name} is working. Another engine's model can be picked once this turn ends.`;
}

/** Under another engine's models: what a pick does (ACH-154, ACH-D172). */
export function switchNote(name: string, engine: EngineKind): string {
  return `Picking one switches ${name} to ${ENGINE_LABELS[engine]} from the next turn, in a new session that starts from a summary of this one. Its name, memory, issues and channels stay.`;
}

/**
 * What picking a row sends: on the agent's own engine, the model, as always; on another engine, the
 * engine and the model, which switches the agent at its next turn (PATCH /api/agents/:id, ACH-155).
 * Nothing when that engine cannot be picked now: its refusal, or the agent is mid-turn.
 */
export function pickChange(agent: Pick<Agent, 'status'>, tab: EngineTab, row: ModelRow): AgentPatch | null {
  if (tab.current) return { model: modelRowValue(row) };
  if (tab.refusal || midTurn(agent)) return null;
  return { engine: tab.engine, model: modelRowValue(row) };
}

export interface EffortRow {
  /** '' is Default: whatever the CLI is configured for. */
  value: string;
  label: string;
  hint?: string;
}

/**
 * The effort submenu: Default first (with what it resolves to), then each level. A level the agent
 * has that the model no longer lists still shows, so the check mark has a row.
 */
export function effortRows(agent: Pick<Agent, 'model' | 'effort'>, models: EngineModels | undefined): EffortRow[] {
  const values = effortOptions(agent, models);
  const all = agent.effort && !values.includes(agent.effort) ? [...values, agent.effort] : values;
  const fallback = models?.defaultEffort;
  return [
    { value: '', label: 'Default', hint: fallback ? effortName(fallback) : undefined },
    ...all.map(value => ({ value, label: effortName(value) })),
  ];
}

/** Whether the menu has an effort row: the model has levels, or the agent already picked one. */
export function hasEffortRow(agent: Pick<Agent, 'model' | 'effort'>, models: EngineModels | undefined): boolean {
  return effortOptions(agent, models).length > 0 || Boolean(agent.effort);
}

export type ModelRow =
  | { kind: 'default'; label: string; hint: string }
  | { kind: 'model'; model: ModelOption }
  | { kind: 'custom'; value: string };

/** The value a row sets the agent's model to. */
export function modelRowValue(row: ModelRow): string {
  return row.kind === 'default' ? '' : row.kind === 'model' ? row.model.value : row.value;
}

/**
 * The model flyout's rows for a search: Default, the matching models, the agent's own custom id if
 * it is one, and, when the search names no model exactly, the search itself as a custom model id.
 */
export function modelRows(agent: Pick<Agent, 'model'>, models: EngineModels | undefined, query: string): ModelRow[] {
  const needle = query.trim().toLowerCase();
  // Every word must match somewhere, so "opus router" finds OpenRouter's Opus.
  const words = needle.split(/\s+/).filter(Boolean);
  const matches = (...texts: string[]) => !words.length || words.every(word => texts.some(text => text.toLowerCase().includes(word)));
  const listed = models?.models ?? [];
  const defaultHint = models?.discovered ? models.defaultLabel : 'CLI setting';
  const rows: ModelRow[] = [];
  if (matches('Default', defaultHint)) rows.push({ kind: 'default', label: 'Default', hint: defaultHint });
  for (const model of listed) if (matches(model.label, model.value, model.description, model.group ?? '')) rows.push({ kind: 'model', model });
  if (agent.model && !(models?.models ?? []).some(m => m.value === agent.model) && matches(agent.model)) {
    rows.push({ kind: 'model', model: { value: agent.model, label: agent.model, description: 'Custom model id', efforts: [] } });
  }
  const exact = rows.some(row => row.kind === 'model' && (row.model.value.toLowerCase() === needle || row.model.label.toLowerCase() === needle));
  // Model ids have no spaces, so a multi-word search is only a search.
  if (needle && !exact && !/\s/.test(needle)) rows.push({ kind: 'custom', value: query.trim() });
  return rows;
}

/** Which row the flyout highlights first: the agent's current model, else the top row. */
export function currentModelRow(rows: ModelRow[], agent: Pick<Agent, 'model'>): number {
  const index = rows.findIndex(row => row.kind !== 'custom' && modelRowValue(row) === agent.model);
  return index >= 0 ? index : 0;
}
