import { useEffect, useState } from 'react';
import type { DirListing } from '../../shared/types.ts';
import { REMOTE_FOLDERS_MAX } from '../../shared/remote.ts';
import { api, ApiError } from '../api.ts';
import { attempt, useApp } from '../store.ts';
import { shortPath } from '../format.ts';
import { INPUT, Loading, PRIMARY } from '../ui/common.tsx';
import { ArrowLeft, ChevronRight, Folder, FolderPlus, GitBranch } from '../mono/icons.tsx';
import { Modal } from '../mono/Modal.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Group, Row } from '../mono/settings.tsx';
import { folderError } from '../remote/machines.ts';
import { useMachines } from '../remote/machinesStore.ts';
import { submitKey } from './submitKey.ts';
import { friendlyMachineName } from '../../shared/machineName.ts';

/** One folder's subfolders: this Mac's (`/api/fs`, marking the ones that look like code projects) or a paired Mac's. */
interface Listing extends DirListing {
  /** More folders than a paired Mac lists at once (REMOTE_FOLDERS_MAX). */
  truncated?: boolean;
}

/**
 * Pick a folder to open as a project: on this Mac, or with `machineId` on that paired Mac (ACH-92).
 * There it lists only folders in that Mac's home (GET /api/machines/:id/folders), never creates one,
 * and the folder is added there.
 */
export function AddProjectDialog({ machineId, onClose, onAdded }: { machineId?: string; onClose: () => void; onAdded?: (projectId: string) => void }) {
  const localHome = useApp(s => s.snapshot?.home ?? '');
  const machine = useMachines().find(m => m.id === machineId);
  // A paired Mac's home is the folder its listing starts at (the one with no parent).
  const [machineHome, setMachineHome] = useState('');
  const home = machine ? machineHome : localHome;
  const [path, setPath] = useState(machine ? '' : localHome);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  // A paired Mac's refusal names it (folderError); this Mac's errors are shown as they come.
  const why = (err: unknown) => (machine && err instanceof ApiError ? folderError(err.code, err.message, friendlyMachineName(machine.name)) : (err as Error).message);

  const browse = (dir: string) => {
    setError(null);
    const list: Promise<Listing> = machine
      ? api.machineFolders(machine.id, dir || undefined).then(r => ({ path: r.path, parent: r.parent, dirs: r.dirs.map(d => ({ ...d, isProject: false })), truncated: r.truncated }))
      : api.listDirs(dir);
    list.then(result => {
      setListing(result);
      setPath(result.path);
      if (machine && result.parent === null) setMachineHome(result.path);
    }, err => setError(why(err)));
  };

  useEffect(() => { browse(machine ? '' : localHome); }, [localHome, machine?.id]);

  const add = async (create = false) => {
    setBusy(true);
    // A paired Mac's refusal shows where its folders do, not as a toast.
    const project = machine
      ? await api.addProject({ machineId: machine.id, path, name: name.trim() || undefined }).catch(err => { setError(why(err)); return undefined; })
      : await attempt(() => api.addProject({ path, name: name.trim() || undefined, create }));
    setBusy(false);
    if (project) {
      onAdded?.(project.id);
      onClose();
    }
  };

  return (
    <Modal
      title={machine ? `Add project on ${friendlyMachineName(machine.name)}` : 'Add project'}
      description={machine ? 'Agents there work inside this folder, or in worktrees of its repository.' : 'Agents work inside this folder, or in worktrees of its repository.'}
      size="md"
      fitViewport
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto min-w-0 truncate font-mono text-[11px] text-content/45" title={path}>{shortPath(path, home)}</span>
          <SecondaryButton onClick={onClose}>Cancel</SecondaryButton>
          <button type="button" className={PRIMARY} disabled={busy || !path.trim() || Boolean(machine && error)} onClick={() => void add()}>Open this folder</button>
        </>
      }
    >
      <div className="px-4 pb-5 pt-4">
        <form className="pb-3" onSubmit={e => { e.preventDefault(); browse(path); }}>
          <input value={path} onChange={e => setPath(e.target.value)} className={`${INPUT} font-mono`} spellCheck={false} aria-label="Folder" />
        </form>
        <Group title="Folders" description={machine ? 'Folders in its home. Hidden folders and Library are not listed.' : 'Folders that look like code projects are marked with a branch.'}>
          <div className="h-64 overflow-y-auto p-1">
            {error ? (
              <div className="p-2 font-sans text-[12px]">
                <p className="text-danger">{error}</p>
                {/* A paired Mac never creates a folder from here. */}
                {machine ? null : <div className="mt-2"><SecondaryButton onClick={() => void add(true)}><FolderPlus className="size-3.5" strokeWidth={1.75} /> Create this folder</SecondaryButton></div>}
              </div>
            ) : !listing ? <Loading className="p-2" /> : (
              <>
                {listing.parent ? (
                  <button type="button" onClick={() => browse(listing.parent!)} title={listing.parent} className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left font-sans text-[12px] text-content/60 transition-colors duration-100 hover:bg-content/5 hover:text-content">
                    <ArrowLeft className="size-3.5" strokeWidth={1.75} /> Up one folder
                  </button>
                ) : null}
                {listing.dirs.map(dir => (
                  <button key={dir.path} type="button" onClick={() => browse(dir.path)} className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left font-sans text-[12px] transition-colors duration-100 hover:bg-content/5">
                    {dir.isProject ? <GitBranch className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} /> : <Folder className="size-3.5 shrink-0 text-content/45" strokeWidth={1.75} />}
                    <span className={`min-w-0 truncate ${dir.isProject ? 'text-content' : 'text-content/75'}`}>{dir.name}</span>
                    <ChevronRight className="ml-auto size-3 shrink-0 text-content/30" strokeWidth={1.75} />
                  </button>
                ))}
                {!listing.dirs.length ? <p className="p-2 font-sans text-[12px] text-content/45">No subfolders.</p> : null}
                {listing.truncated ? <p className="p-2 font-sans text-[12px] text-content/45">The first {REMOTE_FOLDERS_MAX} folders. Type a path above to go further.</p> : null}
              </>
            )}
          </div>
        </Group>
        <Group title="Project">
          <Row label="Display name" description="Optional. Defaults to the folder name.">
            <input value={name} onChange={e => setName(e.target.value)} onKeyDown={submitKey(!busy && Boolean(path.trim()), () => void add())} placeholder={path.split('/').filter(Boolean).pop() ?? ''} className={`${INPUT} w-44`} />
          </Row>
        </Group>
      </div>
    </Modal>
  );
}
