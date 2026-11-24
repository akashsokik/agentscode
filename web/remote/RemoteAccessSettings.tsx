/**
 * Settings > Remote access: this Mac as the host (ACH-86 look, Kai PASS; ACH-88). Wired to ACH-85's
 * local-only routes (docs/ACH-85-remote-api.md), polled while the page is open since they never go
 * on the event feed. MonoCode's Group and Row (ACH-D83), flat, no shortcut hints (ACH-D81).
 * - Before you start: Local Network permission, information only. The host only listens, which
 *   the permission does not gate (Apple TN3179), so there is no state, no probe and no gate here;
 *   it matters on the laptop (Settings > Machines, ACH-D124).
 * - Access: the switch, and a line for each state and error.code; Try again is PATCH {}.
 * - Network: the address from the server's list (a LAN one gets a quiet "not encrypted" line), and
 *   the port. A refused address is PATCH's 400 and changes nothing.
 * - Paired devices: Create pairing link (only while listening; the server answers 409 otherwise),
 *   the waiting link, and each device with Revoke and its confirm under the row.
 */
import { Fragment, useState } from 'react';
import type { RemotePairing, RemoteStatus } from '../../shared/remote.ts';
import { api, ApiError } from '../api.ts';
import { Check, Clock, Copy, Plus, RefreshCw } from '../mono/icons.tsx';
import { Modal } from '../mono/Modal.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Group, Row, Select, Toggle } from '../mono/settings.tsx';
import { INPUT } from '../ui/common.tsx';
import { EmptyLine, InlineConfirm, QrCode, usePoll, useTick } from './parts.tsx';
import { accessLine, addressHint, addressLine, addressTitle, addressValue, countdown, deviceLine, HOST_PERMISSION_INFO, portLine } from './remoteText.ts';

const TryAgain = ({ onClick }: { onClick: () => void }) => (
  <SecondaryButton onClick={onClick}><RefreshCw className="size-3.5" strokeWidth={1.75} /> Try again</SecondaryButton>
);

export function RemoteAccessSettings() {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [problem, setProblem] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const [port, setPort] = useState<string | null>(null);
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const now = useTick(15_000);

  usePoll(async () => {
    try { setStatus(await api.remote()); setProblem(''); } catch (e) { setProblem((e as Error).message); }
  }, 3000);

  const patch = async (change: Parameters<typeof api.updateRemote>[0]) => {
    try {
      setStatus(await api.updateRemote(change));
      setRefused(null);
      setProblem('');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'address-refused' && typeof change.address === 'string') setRefused(change.address);
      else setProblem((e as Error).message);
    }
  };
  const createLink = async () => {
    try { setPairing(await api.createPairing()); setProblem(''); setStatus(await api.remote()); } catch (e) { setProblem((e as Error).message); }
  };

  if (!status) {
    return problem ? <Group title="Access"><Row id="remote-access" label="Remote access" description={problem} tone="danger" /></Group> : null;
  }
  const on = status.enabled;
  const listening = status.state === 'listening';
  const access = accessLine(status);
  const address = addressLine(status, refused);
  const portWords = portLine(status);
  const chosen = status.addresses.find(a => a.address === status.address);
  const portValue = port ?? String(status.port);
  const commitPort = () => {
    const n = Number(portValue);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535 && n !== status.port) void patch({ port: n });
    else setPort(null);
  };

  return (
    <>
      <Group title="Before you start">
        <Row id="remote-local-network" label="Local Network permission" description={HOST_PERMISSION_INFO} />
      </Group>

      <Group title="Access">
        <Row id="remote-access" label="Let other devices connect" description={problem || access.text} tone={problem ? 'danger' : access.tone}>
          {status.state === 'error' ? <TryAgain onClick={() => void patch({})} /> : null}
          <Toggle label="Let other devices connect" on={on} onChange={enabled => void patch({ enabled })} />
        </Row>
      </Group>

      {on ? (
        <Group title="Network">
          <Row id="remote-address" label="Address" description={address.text} tone={address.tone}>
            <Select
              label="Address"
              value={status.address ?? ''}
              disabled={!status.addresses.length}
              menuWidth={400}
              options={status.addresses.length
                ? status.addresses.map(a => ({ value: a.address, label: addressTitle(a), hint: addressHint(a) }))
                : [{ value: '', label: addressValue(undefined, null), disabled: true }]}
              onChange={next => void patch({ address: next })}
            />
          </Row>
          <Row id="remote-port" label="Port" description={portWords.text} tone={portWords.tone}>
            {status.error?.code === 'port-in-use' ? <SecondaryButton onClick={() => void patch({ port: status.port + 1 })}>Use {status.port + 1}</SecondaryButton> : null}
            <div className="w-20">
              <input
                type="number"
                min={1024}
                max={65535}
                aria-label="Port"
                value={portValue}
                onChange={e => setPort(e.target.value)}
                onBlur={commitPort}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                className={`${INPUT} ${portWords.tone === 'danger' ? 'border-danger/60' : ''}`}
              />
            </div>
          </Row>
        </Group>
      ) : null}

      <Group
        id="remote-devices"
        title="Paired devices"
        description={on && !listening ? 'Creating a pairing link waits until this machine is listening again.' : 'Each device has its own key. Revoke one and it is out at once; the others keep working.'}
        action={<SecondaryButton disabled={!listening} onClick={() => void createLink()}><Plus className="size-3.5" strokeWidth={1.75} /> Create pairing link</SecondaryButton>}
      >
        {status.pairing && !pairing ? (
          <div data-pairing-pending className="flex items-center gap-2 border-b border-content/5 px-4 py-3 text-[12px] text-content/55 last:border-b-0">
            <Clock className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 flex-1">An unused pairing link is waiting. It {countdown(status.pairing.expiresAt - now).replace('Expires', 'expires')} and can&rsquo;t be shown again.</span>
            <SecondaryButton onClick={async () => { await api.cancelPairing().catch(() => undefined); setStatus(await api.remote()); }}>Cancel link</SecondaryButton>
          </div>
        ) : null}
        {status.devices.length ? status.devices.map(d => (
          <Fragment key={d.id}>
            <Row label={d.name} description={deviceLine(d, now)}>
              <SecondaryButton danger onClick={() => setRevoking(revoking === d.id ? null : d.id)} aria-expanded={revoking === d.id}>Revoke</SecondaryButton>
            </Row>
            {revoking === d.id ? (
              <InlineConfirm
                title={`Revoke ${d.name}?`}
                actions={<>
                  <SecondaryButton danger onClick={async () => { setRevoking(null); await api.revokeDevice(d.id).catch(e => setProblem((e as Error).message)); setStatus(await api.remote()); }}>Revoke</SecondaryButton>
                  <SecondaryButton onClick={() => setRevoking(null)}>Cancel</SecondaryButton>
                </>}
              >
                It disconnects at once, its terminals close, and it can&rsquo;t reach this machine again until you pair it with a new link.
              </InlineConfirm>
            ) : null}
          </Fragment>
        )) : <EmptyLine>{on ? 'No devices yet. Pair another machine to use this machine’s agents from it.' : 'No devices yet. Turn on access, then pair another machine.'}</EmptyLine>}
      </Group>

      {pairing ? (
        <PairingDialog
          pairing={pairing}
          where={`${chosen ? `${chosen.kind === 'tailscale' ? 'Tailscale' : 'LAN'} ` : ''}${status.url ?? ''}`.trim()}
          onNew={() => void createLink()}
          onClose={() => setPairing(null)}
        />
      ) : null}
    </>
  );
}

/**
 * The link, shown once (POST /api/remote/pairing): its code, the countdown, New link (which replaces
 * it) and the whole link wrapped with one labelled Copy. MonoCode's mobile.rs pairing panel in the
 * app's Modal.
 */
function PairingDialog({ pairing, where, onNew, onClose }: { pairing: RemotePairing; where: string; onNew: () => void; onClose: () => void }) {
  const now = useTick(1000);
  const left = pairing.expiresAt - now;
  const expired = left <= 0;
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard?.writeText(pairing.link).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Modal title="Pair a device" description={where} size="sm" onClose={onClose}>
      <div className="flex flex-col items-center px-5 pb-5">
        <p className="mt-1 text-center text-[12px] leading-relaxed text-content/50">
          On the other machine, open PodCode, then Settings, Machines, <span className="font-medium text-content/80">Add a machine</span>. Scan this code or paste the link.
        </p>
        <div className="mt-4 flex w-[232px] flex-col items-center">
          <div data-qr-box className="relative size-[232px] shrink-0 overflow-hidden rounded-2xl bg-white p-[10px]">
            <div className={`size-full ${expired ? 'opacity-15' : ''}`}><QrCode text={pairing.link} /></div>
            {expired ? (
              <div className="absolute inset-0 grid place-items-center">
                <button type="button" onClick={onNew} className="rounded-lg bg-black px-3 py-2 text-[13px] font-medium text-white">New link</button>
              </div>
            ) : null}
          </div>
          <div className="mt-1.5 flex h-10 w-full items-center gap-2 pl-1 text-[12px] text-content/50">
            <Clock className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="flex-1 tabular-nums">{countdown(left)}</span>
            <button type="button" title="Make a new link" aria-label="Make a new link" onClick={onNew} className="grid size-7 shrink-0 place-items-center rounded-md text-content/45 transition-colors duration-150 hover:bg-content/8 hover:text-content">
              <RefreshCw className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>
        <div className="mt-1 flex w-full items-start gap-2">
          <div data-link-field role="textbox" aria-readonly="true" aria-label="Pairing link" className={`min-w-0 flex-1 select-all break-all rounded-md border border-content/15 px-2 py-1 font-mono text-[11.5px] leading-relaxed text-content ${expired ? 'opacity-40' : ''}`}>
            {pairing.link}
          </div>
          <SecondaryButton disabled={expired} onClick={() => void copy()}>
            {copied ? <Check className="size-3.5" strokeWidth={2} /> : <Copy className="size-3.5" strokeWidth={1.75} />} {copied ? 'Copied' : 'Copy'}
          </SecondaryButton>
        </div>
        <p className="mt-3 text-center text-[12px] leading-relaxed text-content/45">Works once, for one device, for 10 minutes. It is shown only here: close this and you make a new one.</p>
      </div>
    </Modal>
  );
}
