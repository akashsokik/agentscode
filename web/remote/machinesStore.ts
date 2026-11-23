// The laptop's machines for the sidebar and the composer (ACH-88): fetched from /api/machines while
// anything shows them, every few seconds. A build without the client API (404) stops asking and
// shows no machines. Settings > Machines polls on its own, faster, while it is open.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api.ts';
import type { MachineView } from './machines.ts';

const EVERY = 5000;
let machines: readonly MachineView[] = [];
let timer = 0;
let unsupported = false;
const listeners = new Set<() => void>();

async function refresh(): Promise<void> {
  try {
    const next = await api.machines();
    if (JSON.stringify(next) !== JSON.stringify(machines)) { machines = next; listeners.forEach(l => l()); }
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) { unsupported = true; stop(); }
  }
}
function start(): void {
  if (timer || unsupported || typeof window === 'undefined') return;
  void refresh();
  timer = window.setInterval(() => void refresh(), EVERY);
}
function stop(): void {
  if (timer) window.clearInterval(timer);
  timer = 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) stop();
  };
}

/** This laptop's machines, as the client API last reported them. */
export function useMachines(): readonly MachineView[] {
  return useSyncExternalStore(subscribe, () => machines, () => machines);
}
