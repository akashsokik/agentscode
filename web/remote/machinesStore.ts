// The laptop's paired machines (ACH-88): the snapshot's `machines`, kept live by the `machines` event
// (docs/ACH-88-client-api.md). The sidebar, the composer and Settings > Machines read them here.
import type { MachineView } from '../../shared/machines.ts';
import type { Agent, EngineModels } from '../../shared/types.ts';
import { useApp } from '../store.ts';

const NONE: readonly MachineView[] = [];

export function useMachines(): readonly MachineView[] {
  return useApp(s => s.snapshot?.machines) ?? NONE;
}

/**
 * An agent's engine models for its model picker: a machine's agent reads that machine's lists
 * (machines[].models, docs/ACH-88-client-api.md), since the other Mac's CLIs offer them; null until it
 * has connected once. This Mac's agents read this Mac's.
 */
export function useAgentModels(agent: Pick<Agent, 'engine' | 'machine'> | undefined): EngineModels | undefined {
  return useApp(s => {
    if (!agent) return undefined;
    if (!agent.machine) return s.snapshot?.models[agent.engine];
    return s.snapshot?.machines?.find(m => m.id === agent.machine?.id)?.models?.[agent.engine] ?? undefined;
  });
}
