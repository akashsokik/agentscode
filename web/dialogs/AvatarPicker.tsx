/**
 * Agent Settings > General > Avatar: pick a head and a colour, or shuffle. Quiet rows of small
 * choices, no boxes; the chosen one carries the selection fill. Saved with the dialog. A bot head's
 * face is part of the head (ACH-D158), so there is no choice of eyes; a stored one is kept as it is.
 */
import type { ReactNode } from 'react';
import { AVATAR_COLORS, AVATAR_HEAD, AVATAR_HEAD_NAMES, CHOOSABLE_SHAPES, freshLook, isSuperPair, type AvatarLook } from '../../shared/avatar.ts';
import { AVATAR_FILL, AvatarGlyph } from '../ui/Avatar.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';

const headName = (shape: AvatarLook['shape']) => AVATAR_HEAD_NAMES[AVATAR_HEAD[shape]];

function Choice({ selected, label, onPick, disabled = false, children }: { selected: boolean; label: string; onPick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      onClick={onPick}
      disabled={disabled}
      className={`grid size-8 place-items-center rounded-md transition-colors duration-150 disabled:opacity-30 ${selected ? 'bg-selection' : 'hover:bg-content/6'}`}
    >
      {children}
    </button>
  );
}

export function AvatarPicker({ look, others, onChange }: { look: AvatarLook; others: AvatarLook[]; onChange: (look: AvatarLook) => void }) {
  return (
    <div className="flex flex-col gap-2 px-4 pb-4 pt-1">
      <div className="flex items-center gap-3">
        <AvatarGlyph colour look={look} seed="preview" className="size-10" />
        <SecondaryButton onClick={() => onChange(freshLook(others))}>Shuffle</SecondaryButton>
      </div>
      <div role="radiogroup" aria-label="Head" className="flex flex-wrap gap-0.5">
        {CHOOSABLE_SHAPES.map(shape => (
          <Choice key={shape} label={isSuperPair({ shape, color: look.color }) ? `${headName(shape)} (the SuperAgent's in this colour)` : headName(shape)} disabled={isSuperPair({ shape, color: look.color })} selected={look.shape === shape} onPick={() => onChange({ ...look, shape })}>
            <AvatarGlyph colour look={{ ...look, shape }} animate={false} className="size-5" />
          </Choice>
        ))}
      </div>
      <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-0.5">
        {AVATAR_COLORS.map(color => (
          <Choice key={color} label={isSuperPair({ shape: look.shape, color }) ? `${color[0].toUpperCase() + color.slice(1)} (the SuperAgent's with this head)` : color[0].toUpperCase() + color.slice(1)} disabled={isSuperPair({ shape: look.shape, color })} selected={look.color === color} onPick={() => onChange({ ...look, color })}>
            <span aria-hidden className="size-4 rounded-full" style={{ background: AVATAR_FILL[color] }} />
          </Choice>
        ))}
      </div>
    </div>
  );
}
