/**
 * Agent avatars: dot-matrix bot heads (ACH-121, ACH-D158), one of twelve chosen by the agent's shape,
 * lit from the upper left, in its colour, the face made of gaps in the grid. Inline SVG on a 32px
 * grid. The face carries the mood (styles.css): an occasional blink (the gaps close), the eyes up
 * while it waits for you (the gaps' lower dots show), down when the last turn failed (the upper
 * ones). Working shows in the status marks beside it. The blink stops for reduced motion; the moods
 * stay, as they are not motion. Decorative: the agent's name always sits beside it.
 *
 * PodCode's logo is not an avatar: web/ui/BrandMark.tsx draws it from shared/logo.ts (ACH-D161).
 */
import type { Agent } from '../../shared/types.ts';
import { useAvatarStyle } from '../avatarStyle.ts';
import { colourParts, inkParts } from '../avatarStylePreference.ts';
import { AVATAR_FILL, agentLook, avatarDelay, avatarMood, avatarParts, isSmallAvatar, type AvatarLook, type AvatarMood, type AvatarPart } from '../../shared/avatar.ts';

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
  // in ink, or all in colour (the SuperAgent's head in its violet).
  const ink = useAvatarStyle() === 'ink' && !colour;
  const drawn = avatarParts(look, mood, isSmallAvatar(classSize(className)));
  const parts = ink ? inkParts(drawn) : colourParts(look, drawn);
  return <BotGlyph parts={parts} mood={mood} seed={seed} className={className} animate={animate} />;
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

/**
 * A bot head: its ink discs, its colour discs, then the face's lids three ways: all of them for the
 * blink, the top ones for the tired face, the bottom ones for looking up (styles.css shows each).
 */
function BotGlyph({ parts, mood, seed, className, animate }: { parts: AvatarPart[]; mood: AvatarMood; seed: string; className: string; animate: boolean }) {
  const lids = parts.flatMap(part => (part.kind === 'lid' ? [part] : []));
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden
      focusable="false"
      data-avatar-mood={mood}
      className={`avatar avatar-bot shrink-0 select-none ${animate ? 'avatar-live' : ''} ${className}`}
      style={{ ['--avatar-delay' as string]: avatarDelay(seed) }}
    >
      {parts.map((part, i) => (part.kind === 'dots' ? <path key={i} d={part.d} fill={part.fill} fillOpacity={part.opacity} /> : null))}
      <g className="avatar-blink">{lids.map((part, i) => <Lid key={i} part={part} />)}</g>
      <g className="avatar-lids-top">{lids.map((part, i) => (part.side === 'top' ? <Lid key={i} part={part} /> : null))}</g>
      <g className="avatar-lids-bottom">{lids.map((part, i) => (part.side === 'bottom' ? <Lid key={i} part={part} /> : null))}</g>
    </svg>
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
