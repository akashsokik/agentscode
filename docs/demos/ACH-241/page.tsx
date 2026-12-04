// ACH-241 demo (ACH-D200 follow-up): more ASCII backgrounds, our own procedural designs, behind a
// conversation and Home at the app's ASCII opacity, with Settings' "ASCII style" row. A look demo
// only: nothing in web/ changes.
//
// index.html?theme=dark|light&style=<style>&t=<s>&freeze=1&reduce=1
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { runHalftone } from '../../../web/halftone.ts';
import { BACKGROUND_FADE, ORB_STILL, type AppBackground } from '../../../web/orb.ts';
import { AgentAvatar, AvatarGlyph } from '../../../web/ui/Avatar.tsx';
import { Group, Row, Segmented } from '../../../web/mono/settings.tsx';
import { SUPER_LOOK } from '../../../shared/avatar.ts';
import { ArrowUp } from '../../../web/mono/icons.tsx';
import { ASCII_STYLE_LABEL, ASCII_STYLES, styleFrame, type AsciiStyle } from './styles.ts';
import './demo.css';

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle('theme-light', params.get('theme') === 'light');
if (params.get('reduce') === '1') {
  const real = window.matchMedia.bind(window);
  window.matchMedia = (query: string) => (query.includes('prefers-reduced-motion') ? { ...real(query), matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} } as MediaQueryList : real(query));
}
const frozen = params.get('freeze') === '1';
const startT = Number(params.get('t') ?? 0);
const light = document.documentElement.classList.contains('theme-light');

/** The recommended style (see the README). */
const DEFAULT: AsciiStyle = 'contours';
/** The styles kept for the app, Orb first; the others are shown and set aside. */
const KEPT: readonly AsciiStyle[] = ['orb', 'contours', 'drift', 'tunnel'];

const drawers = new Set<(t: number) => void>();
(window as unknown as { __asciiAt: (t: number) => void }).__asciiAt = t => { for (const draw of drawers) draw(t); };
const timing: Record<string, { ms: number; n: number }> = {};
(window as unknown as { __asciiTiming: typeof timing }).__asciiTiming = timing;

/**
 * A style on a canvas, as ACH-240's ASCII painter draws the orb: the app's mono font at 11 px, one
 * fillText per row, the theme's text colour at `fade`, through runHalftone (15 fps, paused while
 * hidden or unfocused, a still frame under Reduce Motion), and a frame at once and on every resize.
 */
function AsciiCanvas({ style, fade }: { style: AsciiStyle; fade: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    let width = 0, height = 0, colour = '', colourAt = -Infinity, last = startT;
    const still = ORB_STILL.moon;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const draw = (t: number) => {
      last = t;
      const now = performance.now();
      if (now - colourAt > 1000) { colour = getComputedStyle(canvas).color; colourAt = now; }
      const began = performance.now();
      ctx.clearRect(0, 0, width, height);
      const px = 11;
      ctx.font = `${px}px ${getComputedStyle(canvas).fontFamily}`;
      const cw = ctx.measureText('M').width, ch = px * 1.18;
      const cols = Math.floor(width / cw), rows = Math.floor(height / ch);
      const lines = styleFrame(style, t, cols, rows, ch / cw);
      ctx.fillStyle = colour;
      ctx.globalAlpha = fade;
      ctx.textBaseline = 'top';
      const x0 = (width - cols * cw) / 2, y0 = (height - rows * ch) / 2;
      for (let r = 0; r < rows; r++) if (lines[r].trim()) ctx.fillText(lines[r], x0, y0 + r * ch);
      ctx.globalAlpha = 1;
      const key = `${style}-${Math.round(width)}x${Math.round(height)}`;
      const spent = timing[key] ?? (timing[key] = { ms: 0, n: 0 });
      spent.ms += performance.now() - began;
      spent.n++;
    };
    const resize = () => {
      const box = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      width = box.width; height = box.height;
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(motion.matches ? still : last);
    };
    let stop = () => {};
    const restart = () => {
      stop();
      if (frozen) { draw(startT); return; }
      const started = last;
      stop = runHalftone({
        draw: t => draw(motion.matches ? still : started + t),
        size: () => ({ width, height }),
        now: () => performance.now(),
        requestFrame: callback => requestAnimationFrame(callback),
        cancelFrame: id => cancelAnimationFrame(id),
        hidden: () => document.hidden || !document.hasFocus(),
        onVisibility: listener => {
          document.addEventListener('visibilitychange', listener);
          window.addEventListener('blur', listener);
          window.addEventListener('focus', listener);
          return () => { document.removeEventListener('visibilitychange', listener); window.removeEventListener('blur', listener); window.removeEventListener('focus', listener); };
        },
        reducedMotion: () => motion.matches,
      });
    };
    drawers.add(draw);
    const observer = new ResizeObserver(() => { resize(); restart(); });
    observer.observe(canvas);
    motion.addEventListener('change', restart);
    return () => { drawers.delete(draw); observer.disconnect(); motion.removeEventListener('change', restart); stop(); };
  }, [style, fade]);
  return <canvas ref={ref} aria-hidden className="pointer-events-none absolute inset-0 h-full w-full font-mono text-content" />;
}

const FADE = BACKGROUND_FADE.ascii[light ? 'light' : 'dark'];
const TEAM = [
  { id: 'a', name: 'Ada', avatar: { shape: 'disc', color: 'amber', eyes: 'wide' } },
  { id: 'b', name: 'Bo', avatar: { shape: 'blob', color: 'teal', eyes: 'round' } },
  { id: 'c', name: 'Cy', avatar: { shape: 'block', color: 'rose', eyes: 'wide' } },
] as never[];

/** A conversation as the transcript lays it out: the prompt, the agent's line and its reply. */
function Conversation() {
  return (
    <div className="relative mx-auto flex h-full w-full max-w-[720px] flex-col gap-4 px-6 pt-8 font-sans">
      <div className="ml-auto max-w-[70%] rounded-2xl bg-selection px-3.5 py-2 text-[13.5px] text-content">Add the export button to the Issues board.</div>
      <div className="flex items-center gap-2 text-[12.5px]"><AgentAvatar agent={TEAM[1]} className="size-[22px]" /><span className="font-semibold text-content/90">Bo</span><span className="text-content/45">worked for 2m 14s</span><span className="ml-auto text-[11.5px] tabular-nums text-content/30">22:41</span></div>
      <div className="pl-[30px] text-[13.5px] leading-6 text-content/90">
        <p>Added the export button to the Issues board header.</p>
        <ul className="mt-2 list-disc pl-5">
          <li>It exports the visible columns as CSV, in board order.</li>
          <li>Each row carries the key, title, status, priority, assignee and due date.</li>
          <li>Filters apply: what you see is what you get.</li>
        </ul>
        <p className="mt-2">Tests cover the column order, an empty board, and titles with commas and quotes. The typecheck and the full suite pass.</p>
      </div>
      <div className="mt-auto mb-4 rounded-[14px] border border-content/10 px-3.5 py-3 text-sm text-content/40">Ask Bo… @ for files, / for commands</div>
    </div>
  );
}

function Home() {
  return (
    <div className="relative mx-auto flex h-full w-full max-w-[600px] flex-col items-center px-8 pt-16 font-sans">
      <div aria-hidden className="flex items-end justify-center">
        {TEAM.slice(0, 1).map(a => <AgentAvatar key={(a as { id: string }).id} agent={a} className="mx-px size-[34px]" />)}
        <AvatarGlyph look={SUPER_LOOK} seed="super" className="mx-px size-10" />
        {TEAM.slice(1).map(a => <AgentAvatar key={(a as { id: string }).id} agent={a} className="mx-px size-[34px]" />)}
      </div>
      <h1 className="mt-4 text-center text-[19px] font-semibold tracking-[-0.015em] text-content">What should the team work on?</h1>
      <p className="mt-0.5 text-center text-[12.5px] text-content/45">3 agents, 1 working</p>
      <div className="relative mt-5 w-full max-w-[520px] rounded-[14px] border border-content/10">
        <p className="min-h-11 px-3.5 pb-2 pt-3 text-sm leading-5.5 text-content/40">Ask the SuperAgent, or pick an agent…</p>
        <div className="flex items-center gap-1.5 px-2.5 pb-2.5">
          <span className="flex h-[26px] items-center gap-1.5 rounded-full bg-content/[0.09] pl-1.5 pr-2.5 text-[12px] text-content"><AvatarGlyph look={SUPER_LOOK} seed="super" className="size-4" />SuperAgent</span>
          <span className="primary-action ml-auto grid size-7 place-items-center rounded-lg opacity-35"><ArrowUp className="size-3.5" strokeWidth={2.25} /></span>
        </div>
      </div>
    </div>
  );
}

function Frame({ kind, style, children }: { kind: string; style: AsciiStyle; children: ReactNode }) {
  return (
    <div data-frame={kind} className="relative isolate h-[460px] overflow-hidden rounded-lg border border-content/10 bg-background-base">
      <div className="absolute inset-0 -z-10"><AsciiCanvas key={style} style={style} fade={FADE} /></div>
      {children}
    </div>
  );
}

const NOTES: Record<AsciiStyle, string> = {
  orb: 'ACH-240\'s orb in characters: the Moon light sweeping round.',
  field: 'Flowing terrain: a slow warped height field through the ramp, densest on its high ground.',
  contours: 'Topographic lines of the same terrain, every ninth of its height, drifting slowly. Quiet behind text.',
  gateway: 'An arched portal in perspective: nested arches, a bright opening, a floor and rays falling out of it.',
  drift: 'Sparse characters, each fading in and out on its own slow clock. Barely there.',
  tunnel: 'Broad rings receding into the middle and moving toward you, with faint spokes.',
};

function Demo() {
  const [style, setStyle] = useState<AsciiStyle>((params.get('style') as AsciiStyle) || DEFAULT);
  const [background, setBackground] = useState<AppBackground>('ascii');
  return (
    <div className="body-glass min-h-screen w-screen px-6 py-5 text-content">
      <header className="mb-5 font-sans">
        <h1 className="text-[14px] font-medium">More ASCII backgrounds (ACH-241, ACH-D200)</h1>
        <p className="mt-1 text-[12px] text-content/50">Our own procedural designs, in the app&apos;s mono font and ramp, at the app&apos;s ASCII opacity ({Math.round(FADE * 100)}%). A look demo: nothing in the app changes until it is approved.</p>
      </header>
      <div className="flex flex-col gap-8">
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3 font-sans text-[12px] text-content/50">
            <Segmented<AsciiStyle> label="ASCII style" value={style} onChange={setStyle} options={ASCII_STYLES.map(s => ({ value: s, label: ASCII_STYLE_LABEL[s] }))} />
            <span>{NOTES[style]}</span>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Frame kind="conversation" style={style}><Conversation /></Frame>
            <Frame kind="home" style={style}><Home /></Frame>
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <div className="font-sans">
            <h2 className="text-[13px] font-medium text-content">Each style, at higher contrast</h2>
            <p className="mt-0.5 text-[12px] text-content/50">At 45% so the design shows; in the app they draw at {Math.round(FADE * 100)}%. Kept: {KEPT.map(s => ASCII_STYLE_LABEL[s]).join(', ')}.</p>
          </div>
          <div className="grid grid-cols-3 gap-3">
            {ASCII_STYLES.map(s => (
              <div key={s} data-card={s} className="flex flex-col gap-2 rounded-lg bg-background-base p-2">
                <div className="relative h-[200px] overflow-hidden rounded"><AsciiCanvas style={s} fade={0.45} /></div>
                <div className="flex items-center gap-2 px-1 font-sans text-[12.5px] text-content/70">
                  {ASCII_STYLE_LABEL[s]}
                  {s === DEFAULT ? <span className="rounded bg-selection px-1.5 py-px text-[11px] text-content/80">Recommended</span> : null}
                  {KEPT.includes(s) ? null : <span className="text-[11px] text-content/35">set aside</span>}
                </div>
                <p className="px-1 pb-1 font-sans text-[11.5px] leading-relaxed text-content/45">{NOTES[s]}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <div className="font-sans">
            <h2 className="text-[13px] font-medium text-content">Settings &gt; Appearance</h2>
            <p className="mt-0.5 text-[12px] text-content/50">When Background is ASCII, an ASCII style row appears under it, Orb first.</p>
          </div>
          <div data-settings className="max-w-[720px] rounded-lg bg-background-base p-4">
            <Group title="Appearance">
              <Row label="Background" description="Behind the panes: a dotted orb, characters, the logo's halftone, or nothing.">
                <Segmented<AppBackground> label="Background" value={background} onChange={setBackground} options={[{ value: 'orb', label: 'Orb' }, { value: 'ascii', label: 'ASCII' }, { value: 'logo', label: 'Logo' }, { value: 'none', label: 'None' }]} />
              </Row>
              {background === 'ascii' ? (
                <Row label="ASCII style" description="What the characters draw.">
                  <Segmented<AsciiStyle> label="ASCII style" value={style} onChange={setStyle} options={KEPT.map(s => ({ value: s, label: ASCII_STYLE_LABEL[s] }))} />
                </Row>
              ) : null}
            </Group>
          </div>
        </section>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Demo />);
