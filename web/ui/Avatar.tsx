/**
 * Agent avatars: bot heads (ACH-121, ACH-D158), one of twelve chosen by the agent's shape, the face
 * made of gaps in the grid. Inline SVG on a 32px grid. Appearance > Avatars draws them in solid square
 * cells, bare or on a dark or tinted tile (ACH-126, ACH-D163; Solid on the dark tile by default), or
 * in dots lit from the upper left; in colour or in ink either way (ACH-D64). The face carries the
 * mood (styles.css): an occasional blink (the gaps close), the eyes up while it waits for you (the
 * gaps' lower cells show), down when the last turn failed (the upper ones). Working shows in the
 * status marks beside it. The blink stops for reduced motion; the moods stay, as they are not motion.
 * Decorative: the agent's name always sits beside it.
 *
 * PodCode's logo is not an avatar: web/ui/BrandMark.tsx draws it from shared/logo.ts (ACH-D161).
 */
import { useId, useRef } from 'react';
import { useOffscreenPause } from '../offscreenPause.ts';
import type { Agent } from '../../shared/types.ts';
import { useAvatarShape, useAvatarStyle, useAvatarTile } from '../avatarStyle.ts';
import { colourParts, inkParts } from '../avatarStylePreference.ts';
import { AVATAR_FILL, AVATAR_TILE_BOX, agentLook, avatarDelay, avatarMood, avatarParts, isSmallAvatar, type AvatarLook, type AvatarMood, type AvatarPart } from '../../shared/avatar.ts';

export { AVATAR_FILL };


/**
 * The px size a Tailwind size class asks for (size-4 is 16px, size-[18px] is 18px); 1em and
 * anything unknown count as small, so text-sized avatars get the simplified face.
 */
export function classSize(className: string): number {
  const step = /(?:^|\s)size-(\d+(?:\.\d+)?)(?:\s|$)/.exec(className);
  if (step) return Number(step[1]) * 4;
  const px = /(?:^|\s)size-\[(\d+(?:\.\d+)?)px\]/.exec(className);
  return px ? Number(px[1]) : 16;
}

export function AvatarGlyph({ look, mood = 'calm', seed = '', className = 'size-4', animate = true, colour = false }: {
  look: AvatarLook;
  mood?: AvatarMood;
  /** Spreads blinks out between avatars (the agent id). */
  seed?: string;
  className?: string;
  animate?: boolean;
  /** Always in colour, whatever the Avatars setting: where a colour is being chosen (the avatar picker). */
  colour?: boolean;
  /**
   * Every shape at one visual size, for a column of rows (the sidebar's Agents, ACH-49). Bot heads all
   * sit on one 9 x 9 grid, so there is nothing to fit; it is kept so its callers need not change.
   */
  fit?: boolean;
}) {
  // Appearance > Avatars (ACH-46, ACH-D64): every avatar follows it, the SuperAgent included: all
  // in ink, or all in colour (the SuperAgent's head in its violet); in solid cells on its tile, or
  // in dots (ACH-126, ACH-D163).
  const ink = useAvatarStyle() === 'ink' && !colour;
  const solid = useAvatarShape() === 'solid';
  const tile = useAvatarTile();
  const parts = solid
    ? avatarParts(look, mood, false, { solid: { tile, tone: ink ? 'ink' : 'colour' } })
    : dotParts(look, mood, className, ink);
  return <BotGlyph parts={parts} mood={mood} seed={seed} className={className} animate={animate} />;
}

/** A head in dots, in ink or in colour. */
function dotParts(look: AvatarLook, mood: AvatarMood, className: string, ink: boolean): AvatarPart[] {
  const drawn = avatarParts(look, mood, isSmallAvatar(classSize(className)));
  return ink ? inkParts(drawn) : colourParts(look, drawn);
}

/** A lid: the dot that closes a gap in the face, an ink disc and a colour disc. */
function Lid({ part }: { part: Extract<AvatarPart, { kind: 'lid' }> }) {
  return (
    <g className="avatar-lid">
      <circle cx={part.cx} cy={part.cy} r={part.r} fill={part.ink} fillOpacity={part.inkOpacity} />
      {part.opacity > 0 ? <circle cx={part.cx} cy={part.cy} r={part.r} fill={part.fill} fillOpacity={part.opacity} /> : null}
    </g>
  );
}

/** A lid in solid cells: the face's gaps on one side, closed. */
function CellLid({ part }: { part: Extract<AvatarPart, { kind: 'cellLid' }> }) {
  return <path d={part.d} fill={part.fill} />;
}

/**
 * A bot head: the tile if it has one, its ink discs, its colour discs or its solid cells, then the
 * face's lids three ways: all of them for the blink, the top ones for the tired face, the bottom ones
 * for looking up (styles.css shows each). On a tile the head sits smaller in its middle.
 */
function BotGlyph({ parts, mood, seed, className, animate }: { parts: AvatarPart[]; mood: AvatarMood; seed: string; className: string; animate: boolean }) {
  const tile = parts.find(part => part.kind === 'tile');
  const lids = parts.flatMap(part => (part.kind === 'lid' || part.kind === 'cellLid' ? [part] : []));
  // Its blink and glance loop; off screen they pause (ACH-220).
  const svg = useRef<SVGSVGElement>(null);
  useOffscreenPause(svg, animate);
  const lid = (part: (typeof lids)[number], i: number) => (part.kind === 'lid' ? <Lid key={i} part={part} /> : <CellLid key={i} part={part} />);
  const head = (
    <>
      {parts.map((part, i) => {
        if (part.kind === 'dots') return <path key={i} d={part.d} fill={part.fill} fillOpacity={part.opacity} />;
        if (part.kind === 'cells') return <path key={i} d={part.d} fill={part.fill} />;
        return null;
      })}
      <g className="avatar-blink">{lids.map(lid)}</g>
      <g className="avatar-lids-top">{lids.map((part, i) => (part.side === 'top' ? lid(part, i) : null))}</g>
      <g className="avatar-lids-bottom">{lids.map((part, i) => (part.side === 'bottom' ? lid(part, i) : null))}</g>
    </>
  );
  return (
    <svg
      ref={svg}
      viewBox="0 0 32 32"
      aria-hidden
      focusable="false"
      data-avatar-mood={mood}
      className={`avatar avatar-bot shrink-0 select-none ${animate ? 'avatar-live' : ''} ${className}`}
      style={{ ['--avatar-delay' as string]: avatarDelay(seed) }}
    >
      {tile ? <TileBack tile={tile} /> : null}
      {tile ? <g transform={AVATAR_TILE_BOX.head}>{head}</g> : head}
    </svg>
  );
}

/**
 * The tile under a solid head: flat (Dark), or the Tinted tile's texture (ACH-127, ACH-D165) clipped to
 * its rounded square, over its flat fill in case the image is not drawn.
 */
function TileBack({ tile }: { tile: Extract<AvatarPart, { kind: 'tile' }> }) {
  const clip = `avatar-tile-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  if (!tile.texture) return <rect width="32" height="32" rx={tile.rx} fill={tile.fill} />;
  return (
    <>
      <clipPath id={clip}><rect width="32" height="32" rx={tile.rx} /></clipPath>
      <rect width="32" height="32" rx={tile.rx} fill={tile.fill} />
      <image href={tile.texture} width="32" height="32" preserveAspectRatio="none" clipPath={`url(#${clip})`} />
    </>
  );
}

/** An agent's avatar: its own look and the mood of its status. */
export function AgentAvatar({ agent, className = 'size-4', animate = true, fit = false }: {
  /** Just an id is enough (a removed agent keeps the look its id gives it). */
  agent: { id: string; role?: Agent['role']; avatar?: Agent['avatar']; status?: Agent['status'] };
  className?: string;
  animate?: boolean;
  /** One visual size for every shape (AvatarGlyph's fit). */
  fit?: boolean;
}) {
  return <AvatarGlyph look={agentLook(agent)} mood={avatarMood(agent.status)} seed={agent.id} className={className} animate={animate} fit={fit} />;
}
