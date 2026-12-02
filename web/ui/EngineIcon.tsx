import claudeLogo from '../assets/claude.svg';
import codexLogo from '../assets/codex.svg';
import orcacodeLogo from '../assets/orcacode.svg';
import antigravityLogo from '../assets/antigravity.svg';
import { ENGINE_LABELS, type EngineKind } from '../../shared/types.ts';

// Antigravity's own mark in one colour (ACH-152, ACH-D171). Partial, so an engine added before its logo still draws.
const LOGOS: Partial<Record<EngineKind, string>> = { claude: claudeLogo, codex: codexLogo, orcacode: orcacodeLogo, antigravity: antigravityLogo };
export const ENGINE_NAMES: Record<EngineKind, string> = ENGINE_LABELS;

/** Single-color marks drawn in the text color, so they read on dark and light themes alike. */
const MONOCHROME = new Set<EngineKind>(['orcacode', 'antigravity']);

/** A one-color SVG mark painted with currentColor (MonoCode's MonoIcon). */
export function MonoMark({ src, label, className = 'size-4' }: { src: string; label: string; className?: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`inline-block shrink-0 bg-current ${className}`}
      style={{ maskImage: `url("${src}")`, WebkitMaskImage: `url("${src}")`, maskSize: 'contain', WebkitMaskSize: 'contain', maskRepeat: 'no-repeat', WebkitMaskRepeat: 'no-repeat', maskPosition: 'center', WebkitMaskPosition: 'center' }}
    />
  );
}

/** Provider logo (from MonoCode's provider assets, the OrcaCode site and the agy extension; trademarks of their owners). */
export function EngineIcon({ engine, className = 'size-4' }: { engine: EngineKind; className?: string }) {
  const logo = LOGOS[engine];
  // An engine with no logo yet: a plain flat square in the text color, named for screen readers.
  if (!logo) return <span role="img" aria-label={ENGINE_NAMES[engine]} title={ENGINE_NAMES[engine]} className={`inline-block shrink-0 rounded-[3px] bg-current opacity-40 ${className}`} />;
  if (MONOCHROME.has(engine)) return <MonoMark src={logo} label={ENGINE_NAMES[engine]} className={className} />;
  return <img src={logo} alt={ENGINE_NAMES[engine]} title={ENGINE_NAMES[engine]} className={`shrink-0 select-none ${className}`} draggable={false} />;
}
