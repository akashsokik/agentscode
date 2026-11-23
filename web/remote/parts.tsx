// Small pieces Settings > Remote access and Settings > Machines share (ACH-88): the pairing code, the
// confirm under a row (MonoCode's Remove phone, mobile.rs), a form's foot, the quiet empty line, and
// Open System Settings through the desktop app.
import { useEffect, useState, type ReactNode } from 'react';
import { ExternalLink } from '../mono/icons.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { encodeQr, qrPath } from './qr.ts';

/** The pairing link as a QR code: dark on white with a quiet zone, whatever the theme. */
export function QrCode({ text, className = '' }: { text: string; className?: string }) {
  const code = encodeQr(text);
  const side = code.size + 8;
  return (
    <svg data-qr viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" role="img" aria-label="Pairing code" className={`block size-full ${className}`}>
      <rect width={side} height={side} fill="#fff" />
      <path d={qrPath(code)} fill="#000" />
    </svg>
  );
}

/** The step under a row that asks before something final. */
export function InlineConfirm({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="flex flex-col gap-3 border-b border-content/5 bg-content/3 px-4 py-4 text-[12px] leading-relaxed text-content/60 last:border-b-0">
      <div className="text-[13px] font-medium text-content">{title}</div>
      <p>{children}</p>
      <div className="flex gap-2">{actions}</div>
    </div>
  );
}

/** A form's last row: a quiet line, then its buttons. */
export function FormFoot({ children, actions }: { children: ReactNode; actions: ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-4 py-3">
      <span className="min-w-0 flex-1 text-[12px] leading-relaxed text-content/45">{children}</span>
      {actions}
    </div>
  );
}

/** A card with nothing in it yet. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <div className="px-4 py-6 text-center text-[13px] text-content/45">{children}</div>;
}

/** System Settings > Privacy & Security > Local Network (docs/ACH-85-remote-api.md). */
export const LOCAL_NETWORK_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';
type DesktopSystem = { openLocalNetworkSettings?: () => Promise<unknown> | void };

/** Opens Local Network settings: through the desktop app when it is there, else by its URL. */
export function openLocalNetworkSettings(): void {
  const system = (window as unknown as { podcodeDesktop?: { system?: DesktopSystem } }).podcodeDesktop?.system;
  if (system?.openLocalNetworkSettings) void system.openLocalNetworkSettings();
  else window.location.href = LOCAL_NETWORK_SETTINGS_URL;
}

export function OpenSystemSettings() {
  return (
    <SecondaryButton onClick={openLocalNetworkSettings}>
      <ExternalLink className="size-3.5" strokeWidth={1.75} /> Open System Settings
    </SecondaryButton>
  );
}

/** Re-renders every `ms` while mounted, for countdowns and "last seen". */
export function useTick(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms]);
  return now;
}

/** Calls `load` now and every `ms` while mounted (these settings are not on the event feed). */
export function usePoll(load: () => Promise<void> | void, ms: number): void {
  useEffect(() => {
    let alive = true;
    const run = () => { if (alive) void load(); };
    run();
    const timer = window.setInterval(run, ms);
    return () => { alive = false; window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms]);
}
