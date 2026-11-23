// The laptop's paired machines (ACH-88): the snapshot's `machines`, kept live by the `machines` event
// (docs/ACH-88-client-api.md). The sidebar, the composer and Settings > Machines read them here.
import type { MachineView } from '../../shared/machines.ts';
import { useApp } from '../store.ts';

const NONE: readonly MachineView[] = [];

export function useMachines(): readonly MachineView[] {
  return useApp(s => s.snapshot?.machines) ?? NONE;
}
