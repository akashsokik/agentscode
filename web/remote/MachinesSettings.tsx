/**
 * Settings > Machines: this laptop as the client (ACH-86 look, Kai PASS; ACH-88). Wired to Hal's client
 * API (docs/ACH-88-client-api.md): the list is the snapshot's `machines`, live through the `machines`
 * event; adding, removing and reconnecting are its routes. The permission is ACH-85's
 * /api/remote/local-network.
 * - Before you start: Local Network permission with its state in quiet words (ACH-D99), Open System
 *   Settings, the why line and, when blocked, the VPN line (ACH-D124). Add a machine, Continue and
 *   Connect wait while it is "Not allowed yet"; "Can't check right now" does not gate. It checks again (fresh) when the window gets focus back.
 * - Add a machine, in place: paste or scan the link, then name the machine and connect. A link opened
 *   from podcode:// can start it while the permission is not allowed; the row above says why it waits.
 * - Your machines: each state in words under the name, with its own fix. "Local network blocked"
 *   is red with Open System Settings; "unreachable" is amber with Reconnect.
 */
import { Fragment, useEffect, useRef, useState } from 'react';
import type { LocalNetworkState } from '../../shared/remote.ts';
import { api, ApiError } from '../api.ts';
import { ClipboardPaste, Plus, QrCodeScan, RefreshCw } from '../mono/icons.tsx';
import { Modal } from '../mono/Modal.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Group, Row } from '../mono/settings.tsx';
import { INPUT } from '../ui/common.tsx';
import { BUILD } from '../buildInfo.ts';
import { addError, machineLine, readLink } from './machines.ts';
import { useMachines } from './machinesStore.ts';
import { EmptyLine, FormFoot, InlineConfirm, OpenSystemSettings, useTick } from './parts.tsx';
import { LAN_NOTE, permissionLine, WAITS_FOR_PERMISSION } from './remoteText.ts';
import { friendlyMachineName } from '../../shared/machineName.ts';

/** The laptop's Local Network row (ACH-D124). */
export function LocalNetworkRow({ state }: { state: LocalNetworkState }) {
  const line = permissionLine(state);
  return (
    <Group title="Before you start">
      <Row id="machines-local-network" label="Local Network permission" description={line.text} tone={line.tone}>
        <span data-permission-state className="shrink-0 text-[12px] text-content/55">{line.words}</span>
        <OpenSystemSettings />
      </Row>
    </Group>
  );
}

/** Reads the permission, and again (fresh) when the user comes back from System Settings. */
function useLocalNetwork(): LocalNetworkState {
  const [state, setState] = useState<LocalNetworkState>('unknown');
  useEffect(() => {
    let alive = true;
    const check = (fresh: boolean) => api.localNetwork(fresh).then(s => { if (alive) setState(s.state); }).catch(() => undefined);
    void check(false);
    const onFocus = () => void check(true);
    window.addEventListener('focus', onFocus);
    return () => { alive = false; window.removeEventListener('focus', onFocus); };
  }, []);
  return state;
}

type Adding = { step: 1 | 2; link: string; name: string; error: string; blocked: boolean; busy: boolean };

export function MachinesSettings({ link: openedLink }: { link?: string } = {}) {
  const permission = useLocalNetwork();
  // Only "Not allowed yet" (blocked) gates (Dee). "Can't check right now" (unknown) does not: a
  // Tailscale-only laptop has no LAN gateway to probe, yet connects.
  const allowed = permission !== 'blocked';
  const machines = useMachines();
  // Ticks each second only while a machine waits to retry, for its "Trying again in N s".
  const now = useTick(machines.some(m => m.retryAt) ? 1000 : 60_000);
  const [problem, setProblem] = useState('');
  // A link opened from outside (ACH-90) that reads as a pairing link starts at step 2, filled in.
  const [adding, setAdding] = useState<Adding | null>(openedLink ? { step: readLink(openedLink).ok ? 2 : 1, link: openedLink, name: '', error: '', blocked: false, busy: false } : null);
  const [removing, setRemoving] = useState<string | null>(null);
  // Renaming one machine in place: its id and the name being typed (PATCH /api/machines/:id, local only).
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [scanning, setScanning] = useState(false);

  const waits = (what: string) => `${what} ${WAITS_FOR_PERMISSION}`;
  const read = adding ? readLink(adding.link) : null;
  const connect = async () => {
    if (!adding || !allowed) return;
    setAdding({ ...adding, busy: true, error: '', blocked: false });
    try {
      // Left empty, the machine keeps the other Mac's own name.
      await api.addMachine({ link: adding.link.trim(), ...(adding.name.trim() ? { name: adding.name.trim() } : {}) });
      setAdding(null);
    } catch (e) {
      const { text, blocked } = addError(e instanceof ApiError ? e.code : undefined, (e as Error).message);
      setAdding(a => a && { ...a, busy: false, blocked, error: text });
    }
  };

  return (
    <>
      <LocalNetworkRow state={permission} />

      {adding ? (
        <Group title="Add a machine" description={adding.step === 1 ? 'Step 1 of 2. On the other machine: Settings, Remote access, Create pairing link.' : 'Step 2 of 2. Name it, then connect.'}>
          {adding.step === 1 ? (
            <>
              <Row id="machines-add-link" label="Pairing link" description="Paste the link it shows.">
                <div className="w-96">
                  <input aria-label="Pairing link" value={adding.link} placeholder="podcode://..." spellCheck={false} onChange={e => setAdding({ ...adding, link: e.target.value })} className={`${INPUT} font-mono text-[11.5px]`} />
                </div>
                <SecondaryButton onClick={async () => { const text = await navigator.clipboard?.readText().catch(() => ''); if (text) setAdding({ ...adding, link: text.trim() }); }}>
                  <ClipboardPaste className="size-3.5" strokeWidth={1.75} /> Paste
                </SecondaryButton>
              </Row>
              <Row label="Or scan its code" description="Hold the code up to this machine\u2019s camera.">
                <SecondaryButton onClick={() => setScanning(true)}><QrCodeScan className="size-3.5" strokeWidth={1.75} /> Scan with camera</SecondaryButton>
              </Row>
              <FormFoot actions={<>
                <SecondaryButton onClick={() => setAdding(null)}>Cancel</SecondaryButton>
                <SecondaryButton data-add-continue disabled={!allowed || !read?.ok} onClick={() => setAdding({ ...adding, step: 2 })}>Continue</SecondaryButton>
              </>}>
                {!allowed ? `Continue ${WAITS_FOR_PERMISSION}`
                  : !adding.link ? 'The link works once, for 10 minutes.'
                    : read?.ok ? `A link to ${read.host}:${read.port}, ${read.kind === 'tailscale' ? 'Tailscale' : 'LAN'}. It works once.`
                      : read?.error}
              </FormFoot>
            </>
          ) : (
            <>
              <Row id="machines-add-name" label="Name" description="How it shows in your sidebar. Left empty, it keeps the other machine\u2019s name.">
                <div className="w-48"><input aria-label="Name" value={adding.name} placeholder="Its own name" onChange={e => setAdding({ ...adding, name: e.target.value })} className={INPUT} /></div>
              </Row>
              {read?.ok ? (
                <Row label="Address" description={read.kind === 'tailscale' ? 'From the link. Tailscale: encrypted, and it works wherever both machines are signed in.' : `From the link. LAN, so it works on the same network only. ${LAN_NOTE}`}>
                  <span className="font-mono text-[11.5px] text-content/70">{read.host.includes(':') ? `[${read.host}]` : read.host}:{read.port}</span>
                </Row>
              ) : null}
              {adding.error ? (
                <Row label="Could not connect" description={adding.error} tone="danger">
                  {adding.blocked ? <OpenSystemSettings /> : null}
                </Row>
              ) : null}
              <FormFoot actions={<>
                <SecondaryButton onClick={() => setAdding({ ...adding, step: 1, error: '', blocked: false })}>Back</SecondaryButton>
                <SecondaryButton data-add-connect disabled={!allowed || adding.busy} onClick={() => void connect()}>{adding.busy ? 'Connecting…' : 'Connect'}</SecondaryButton>
              </>}>
                {!allowed ? `${adding.blocked ? 'Nothing is wrong with the other machine. ' : ''}Connect ${WAITS_FOR_PERMISSION}` : 'Connecting uses the link up. This machine keeps its own key, which the other machine can revoke.'}
              </FormFoot>
            </>
          )}
        </Group>
      ) : null}

      <Group
        id="machines-list"
        title="Your machines"
        description={allowed ? undefined : waits('Adding a machine')}
        action={adding ? undefined : (
          <SecondaryButton data-add-machine disabled={!allowed} onClick={() => setAdding({ step: 1, link: '', name: '', error: '', blocked: false, busy: false })}>
            <Plus className="size-3.5" strokeWidth={1.75} /> Add a machine
          </SecondaryButton>
        )}
      >
        {problem ? <Row label="Machines" description={problem} tone="danger" /> : null}
        {machines.length ? machines.map(m => {
          const line = machineLine(m, BUILD.version || null, now);
          return (
            <Fragment key={m.id}>
              <Row
                label={renaming?.id === m.id ? (
                  <form className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); const name = renaming.name.trim(); setRenaming(null); if (name && name !== m.name) void api.renameMachine(m.id, name).catch(err => setProblem((err as Error).message)); }}>
                    <div className="w-48"><input aria-label={`Rename ${friendlyMachineName(m.name)}`} autoFocus value={renaming.name} onChange={e => setRenaming({ id: m.id, name: e.target.value })} onKeyDown={e => { if (e.key === 'Escape') setRenaming(null); }} className={INPUT} /></div>
                    <SecondaryButton type="submit">Save</SecondaryButton>
                    <SecondaryButton onClick={() => setRenaming(null)}>Cancel</SecondaryButton>
                  </form>
                ) : friendlyMachineName(m.name)}
                description={line.text}
                tone={line.tone}
              >
                {line.action === 'reconnect' || line.action === 'check-again' ? (
                  <SecondaryButton onClick={() => void api.reconnectMachine(m.id).then(() => setProblem('')).catch(e => setProblem((e as Error).message))}>
                    <RefreshCw className="size-3.5" strokeWidth={1.75} /> {line.action === 'reconnect' ? 'Reconnect' : 'Check again'}
                  </SecondaryButton>
                ) : null}
                {line.action === 'open-settings' ? <OpenSystemSettings /> : null}
                {renaming?.id === m.id ? null : <SecondaryButton onClick={() => setRenaming({ id: m.id, name: friendlyMachineName(m.name) })}>Rename</SecondaryButton>}
                <SecondaryButton disabled={m.state === 'connecting'} onClick={() => setRemoving(removing === m.id ? null : m.id)} aria-expanded={removing === m.id}>Remove</SecondaryButton>
              </Row>
              {removing === m.id ? (
                <InlineConfirm
                  title={`Remove ${friendlyMachineName(m.name)}?`}
                  actions={<>
                    <SecondaryButton danger onClick={() => { setRemoving(null); void api.removeMachine(m.id).catch(e => setProblem((e as Error).message)); }}>Remove</SecondaryButton>
                    <SecondaryButton onClick={() => setRemoving(null)}>Cancel</SecondaryButton>
                  </>}
                >
                  This machine forgets it and its key. Its agents keep running there. To revoke this machine there too, use that machine&rsquo;s Remote access.
                </InlineConfirm>
              ) : null}
            </Fragment>
          );
        }) : <EmptyLine>No machines yet. Add an always-on machine to use its agents here.</EmptyLine>}
      </Group>

      {scanning ? <ScanDialog onClose={() => setScanning(false)} onLink={text => { setScanning(false); setAdding(a => a && { ...a, link: text }); }} /> : null}
    </>
  );
}

type Detector = { detect: (source: CanvasImageSource) => Promise<{ rawValue: string }[]> };

/** Reads the other Mac's code with the camera (BarcodeDetector), and hands back the link. */
function ScanDialog({ onClose, onLink }: { onClose: () => void; onLink: (link: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    const Barcode = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
    if (!Barcode || !navigator.mediaDevices?.getUserMedia) { setProblem('Scanning is not available here. Paste the link instead.'); return; }
    let stream: MediaStream | null = null;
    let timer = 0;
    const detector = new Barcode({ formats: ['qr_code'] });
    void navigator.mediaDevices.getUserMedia({ video: true }).then(s => {
      stream = s;
      if (video.current) { video.current.srcObject = s; void video.current.play(); }
      timer = window.setInterval(async () => {
        if (!video.current || video.current.readyState < 2) return;
        const found = await detector.detect(video.current).catch(() => []);
        const link = found.map(f => f.rawValue).find(v => readLink(v).ok);
        if (link) onLink(link);
      }, 300);
    }).catch(() => setProblem('The camera is not available. Paste the link instead.'));
    return () => { window.clearInterval(timer); stream?.getTracks().forEach(t => t.stop()); };
  }, [onLink]);
  return (
    <Modal title="Scan the pairing code" description="Hold the other machine\u2019s code up to the camera." size="sm" onClose={onClose}>
      <div className="px-5 pb-5">
        {problem ? <p className="text-[12px] text-content/55">{problem}</p> : <video ref={video} muted playsInline className="aspect-square w-full rounded-xl bg-black object-cover" />}
      </div>
    </Modal>
  );
}
