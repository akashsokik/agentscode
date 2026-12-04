import { useSyncExternalStore } from 'react';
import { parseAvatarShape, parseAvatarStyle, parseAvatarTile, type AvatarShape, type AvatarStyle, type AvatarTile } from './avatarStylePreference.ts';
import { parseBackground, type AppBackground } from './orb.ts';
import { parseAsciiStyle, type AsciiStyle } from './asciiStyles.ts';

// The Avatars setting (ACH-46), kept like the theme (web/theme.ts): in this browser's storage,
// shared by every window of the app and followed live when another window changes it. Its three
// parts are kept apart: Colour or Ink, and since ACH-126 (ACH-D163) Dots or Solid, and the tile.
// A saved Colour or Ink stays as it was; the shape and tile start at their defaults, Solid and Dark.
// The Background behind the panes (ACH-240, ACH-D200) is kept the same way, the Orb until picked.

export type { AvatarShape, AvatarStyle, AvatarTile };
const KEY = 'podcode:avatars';
const SHAPE_KEY = 'podcode:avatarShape';
const TILE_KEY = 'podcode:avatarTile';
const BACKGROUND_KEY = 'podcode:background';
const ASCII_STYLE_KEY = 'podcode:asciiStyle';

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
const background = preference<AppBackground>(BACKGROUND_KEY, parseBackground);
const asciiStyle = preference<AsciiStyle>(ASCII_STYLE_KEY, parseAsciiStyle);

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

/** What sits behind the panes: Orb, ASCII, Logo or None (ACH-240, ACH-D200); the Orb until picked. */
export function setBackground(next: AppBackground): void {
  background.set(next);
}

export function useBackground(): AppBackground {
  return useSyncExternalStore(background.subscribe, background.get, background.get);
}

/** What the ASCII background draws (ACH-241, ACH-D201): Orb, Contours, Drift or Tunnel; the Orb until picked. */
export function setAsciiStyle(next: AsciiStyle): void {
  asciiStyle.set(next);
}

export function useAsciiStyle(): AsciiStyle {
  return useSyncExternalStore(asciiStyle.subscribe, asciiStyle.get, asciiStyle.get);
}
