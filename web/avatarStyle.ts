import { useSyncExternalStore } from 'react';
import { parseAvatarShape, parseAvatarStyle, parseAvatarTile, type AvatarShape, type AvatarStyle, type AvatarTile } from './avatarStylePreference.ts';

// The Avatars setting (ACH-46), kept like the theme (web/theme.ts): in this browser's storage,
// shared by every window of the app and followed live when another window changes it. Its three
// parts are kept apart: Colour or Ink, and since ACH-126 (ACH-D163) Dots or Solid, and the tile.
// A saved Colour or Ink stays as it was; the shape and tile start at their defaults, Solid and Dark.

export type { AvatarShape, AvatarStyle, AvatarTile };
const KEY = 'podcode:avatars';
const SHAPE_KEY = 'podcode:avatarShape';
const TILE_KEY = 'podcode:avatarTile';

/** One stored choice: read through its parse, written as is, followed across windows. */
function preference<T extends string>(key: string, parse: (value: string | null) => T) {
  const read = (): T => {
    try {
      return parse(localStorage.getItem(key));
    } catch {
      return parse(null);
    }
  };
  let value = read();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const refresh = () => {
    const next = read();
    if (next === value) return;
    value = next;
    notify();
  };
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) refresh();
  });
  window.addEventListener('focus', refresh);
  return {
    set(next: T): void {
      value = next;
      try {
        localStorage.setItem(key, next);
      } catch {
        // not remembered in private mode
      }
      notify();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: () => value,
  };
}

const style = preference<AvatarStyle>(KEY, parseAvatarStyle);
const shape = preference<AvatarShape>(SHAPE_KEY, parseAvatarShape);
const tile = preference<AvatarTile>(TILE_KEY, parseAvatarTile);

export function setAvatarStyle(next: AvatarStyle): void {
  style.set(next);
}

export function useAvatarStyle(): AvatarStyle {
  return useSyncExternalStore(style.subscribe, style.get, style.get);
}

/** Dots or Solid (ACH-126); Solid until picked. */
export function setAvatarShape(next: AvatarShape): void {
  shape.set(next);
}

export function useAvatarShape(): AvatarShape {
  return useSyncExternalStore(shape.subscribe, shape.get, shape.get);
}

/** No tile, Dark or Tinted (ACH-126); Dark until picked. */
export function setAvatarTile(next: AvatarTile): void {
  tile.set(next);
}

export function useAvatarTile(): AvatarTile {
  return useSyncExternalStore(tile.subscribe, tile.get, tile.get);
}
