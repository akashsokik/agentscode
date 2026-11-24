import { useEffect, useMemo, useState } from 'react';
import { ENGINES, type AgentRole, type Autonomy, type EngineInfo, type EngineKind, type Project } from '../../shared/types.ts';
import { ROLES, rolePreset } from '../../shared/roles.ts';
import { engineProblem } from '../../shared/engines.ts';
import { api } from '../api.ts';
import { AUTONOMY, effortLabel, notSetUp } from '../format.ts';
import { open } from '../layout.ts';
import { SOUL_MAX } from '../memory.ts';
import { attempt, useApp } from '../store.ts';
import { EngineIcon, ENGINE_NAMES as ENGINE_LABEL } from '../ui/EngineIcon.tsx';
import { AGENT_NAMES } from '../quick/route.ts';
import { INPUT, PRIMARY, TEXTAREA } from '../ui/common.tsx';
import { Modal } from '../mono/Modal.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Group, Row, Select, Toggle } from '../mono/settings.tsx';
import { submitKey } from './submitKey.ts';
import { AvatarGlyph } from '../ui/Avatar.tsx';
import { agentLook, freshLook, type AvatarLook } from '../../shared/avatar.ts';
import { beyondOneFolder, choiceValue, initialChoice, type ProjectsChoice } from '../projectPicker.ts';
import { ProjectsPicker } from './ProjectsPicker.tsx';
import { Computer } from '../mono/icons.tsx';
import { canDo, MACHINE_WORDS, machineOf, targetHint, type MachineView } from '../remote/machines.ts';
import { useMachines } from '../remote/machinesStore.ts';
import { friendlyMachineName } from '../../shared/machineName.ts';

const NAMES = AGENT_NAMES;
/** The Machine row's value for this Mac; a paired Mac's is its id. */
const THIS_MAC = 'this-mac';

/** A Mac's own projects: this Mac's (no `machine`), or a paired Mac's, by their tag (ACH-88). */
const projectsOn = (all: readonly Project[], machineId: string | null) => all.filter(p => machineOf(p) === machineId);

/**
 * `projectId` null opens with No project chosen; undefined starts from the first project.
 * `machineId` opens it on that paired Mac (ACH-92); a project id from a paired Mac picks that Mac too.
 */
export function NewAgentDialog({ projectId, machineId, onClose, onAddProject }: { projectId?: string | null; machineId?: string; onClose: () => void; onAddProject: (machineId?: string) => void }) {
  const snapshot = useApp(s => s.snapshot);
  const allProjects = snapshot?.projects ?? [];
  // Where it runs (ACH-92, ACH-D128): this Mac, or a paired Mac, with that Mac's projects, engines
  // and models; everything else is as for this Mac.
  const machines = useMachines();
  const [target, setTarget] = useState(() => machineOf(allProjects.find(p => p.id === projectId) ?? {}) ?? machineId ?? THIS_MAC);
  const machine: MachineView | undefined = machines.find(m => m.id === target);
  const projects = useMemo(() => projectsOn(allProjects, machine?.id ?? null), [allProjects, machine?.id]);
  // A paired Mac's engines, while known; until then nothing is claimed about them.
  const enginesThere = machine ? machine.engines : null;
  const engineInfo = (kind: EngineKind): EngineInfo | undefined => (machine ? enginesThere?.[kind] : snapshot?.engines[kind]);
  const enginesKnown = !machine || enginesThere !== null;
  const taken = useMemo(() => new Set((snapshot?.agents ?? []).map(a => a.name.toLowerCase())), [snapshot?.agents]);
  const [name, setName] = useState(() => NAMES.find(n => !taken.has(n.toLowerCase())) ?? '');
  const [engine, setEngine] = useState<EngineKind>(() => ENGINES.find(kind => engineInfo(kind)?.available) ?? 'claude');
  // The look it will have: a free one, which Shuffle rerolls; Agent Settings changes it later.
  const allAgents = useApp(s => s.snapshot?.agents);
  const takenLooks = useMemo(() => (allAgents ?? []).map(a => agentLook(a)), [allAgents]);
  const [look, setLook] = useState<AvatarLook>(() => freshLook(takenLooks));
  // All projects, or the chosen ones with the start folder first (ACH-D15).
  const [choice, setChoice] = useState<ProjectsChoice>(() => initialChoice(projectId, projects[0]?.id));
  const [role, setRole] = useState<AgentRole>('dev');
  const [instructions, setInstructions] = useState(rolePreset('dev').instructions);
  const [autonomy, setAutonomy] = useState<Autonomy>(rolePreset('dev').autonomy);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [branch, setBranch] = useState('');
  const [useMcp, setUseMcp] = useState(false);
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);

  const models = machine ? machine.models?.[engine] : snapshot?.models[engine];
  const projectIds = choiceValue(choice);
  const noProject = projectIds === null;
  // The start folder: the worktree, if any, is a branch of it; the others are used in place.
  const selectedProject = projects.find(p => p.id === projectIds?.[0]);
  const others = (projectIds ?? []).slice(1).flatMap(id => projects.filter(p => p.id === id));
  const efforts = (model ? models?.models.find(m => m.value === model)?.efforts : undefined) ?? models?.efforts ?? [];
  const engineIssue = enginesKnown ? engineProblem(engine, engineInfo(engine), beyondOneFolder(choice)) : null;
  // A paired Mac that can't take it now says why, where the engine's problem goes.
  const problem = !machine ? engineIssue
    : machine.state !== 'connected' ? `${friendlyMachineName(machine.name)} is ${MACHINE_WORDS[machine.state] ?? machine.state}. Create agent works again once it is back.`
    : !canDo(machine, 'agents:create') ? `${friendlyMachineName(machine.name)} needs a newer PodCode to make agents from here.`
    : engineIssue?.replace('on this machine', `on ${friendlyMachineName(machine.name)}`) ?? null;
  const engineReady = !problem;
  const engineWhere = (() => {
    const info = engineInfo(engine);
    if (!machine) return info?.available ? `${info.path} (v${info.version})` : 'Not installed on this machine.';
    if (!enginesKnown) return `On ${friendlyMachineName(machine.name)}.`;
    return info?.available ? `${info.path} (v${info.version}) on ${friendlyMachineName(machine.name)}` : `Not installed on ${friendlyMachineName(machine.name)}.`;
  })();

  // Another Mac: All projects stays All projects there; Choose starts from its first project. Then
  // its engines and its models.
  const pickTarget = (next: string) => {
    const there = machines.find(m => m.id === next);
    const first = projectsOn(allProjects, there?.id ?? null)[0]?.id;
    setTarget(next);
    setChoice({ mode: choice.mode, ids: first ? [first] : [] });
    const list = there ? there.engines : snapshot?.engines;
    if (list && !list[engine]?.available) setEngine(ENGINES.find(kind => list[kind]?.available) ?? engine);
    setModel('');
    setEffort('');
  };

  useEffect(() => { setModel(''); setEffort(''); }, [engine]);
  useEffect(() => { if (!selectedProject?.isGit) setWorktree(false); }, [selectedProject?.isGit]);

  const pickRole = (next: string) => {
    const preset = rolePreset(next as AgentRole);
    setRole(preset.id);
    setInstructions(preset.instructions);
    setAutonomy(preset.autonomy);
  };

  const create = async () => {
    setBusy(true);
    const agent = await attempt(() => api.createAgent({
      // null is All projects; Create is disabled while Choose has nothing picked (undefined).
      name: name.trim(), engine, projectIds: projectIds === undefined ? [] : projectIds, role, instructions, autonomy, model, effort, avatar: look,
      worktree: !noProject && worktree, branch: (!noProject && worktree && branch.trim()) || undefined, useMcp: engine === 'claude' && useMcp, task: task.trim() || undefined,
      ...(machine ? { machineId: machine.id } : {}),
    }));
    setBusy(false);
    if (agent) {
      open({ kind: 'agent', agentId: agent.id });
      onClose();
    }
  };

  const onSubmitKey = submitKey(!busy && Boolean(name.trim()) && projectIds !== undefined && engineReady, () => void create());

  return (
    <Modal
      title="New agent"
      description="A Claude Code, Codex or OrcaCode session that can message its teammates."
      size="md"
      fitViewport
      onClose={onClose}
      footer={
        <>
          {problem ? <span className="mr-auto font-sans text-[12px] text-warning">{problem}</span> : null}
          <SecondaryButton onClick={onClose}>Cancel</SecondaryButton>
          <button type="button" className={PRIMARY} disabled={busy || !name.trim() || projectIds === undefined || !engineReady} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create agent'}
          </button>
        </>
      }
    >
      <div className="px-4 pb-5 pt-4">
        <Group title="Agent">
          <Row label="Name" description="Teammates address each other by name.">
            <span className="flex items-center gap-2">
              <AvatarGlyph colour look={look} seed="new-agent" className="size-7" />
              <input autoFocus value={name} maxLength={24} onChange={e => setName(e.target.value)} onKeyDown={onSubmitKey} className={`${INPUT} w-44`} />
            </span>
          </Row>
          <Row label="Avatar" description="A look no other agent has. Change it any time in its settings.">
            <SecondaryButton onClick={() => setLook(freshLook(takenLooks))}>Shuffle</SecondaryButton>
          </Row>
          {machines.length ? (
            <Row label="Machine" description="Where it runs. The projects, engines and models below are that machine's.">
              <Select
                label="Machine"
                value={target}
                menuWidth={320}
                onChange={pickTarget}
                options={[
                  { value: THIS_MAC, label: 'This machine', icon: <Computer className="size-4" strokeWidth={1.75} /> },
                  // One that can't take a new agent now stays listed, with why, and can't be picked.
                  ...machines.map(m => {
                    const hint = targetHint(m);
                    return { value: m.id, label: friendlyMachineName(m.name), icon: <Computer className="size-4" strokeWidth={1.75} />, hint: hint ?? undefined, disabled: Boolean(hint) && m.id !== target };
                  }),
                ]}
              />
            </Row>
          ) : null}
          <div className="border-b border-content/5 px-4 py-3.5">
            <ProjectsPicker
              choice={choice}
              onChange={setChoice}
              projects={projects}
              agents={allAgents ?? []}
              engine={engine}
              onAddProject={() => { onClose(); onAddProject(machine?.id); }}
              addLabel={machine ? `Add project on ${friendlyMachineName(machine.name)}…` : undefined}
            />
          </div>
          <Row label="Engine" description={engineWhere}>
            <Select label="Engine" value={engine} onChange={value => setEngine(value as EngineKind)} options={ENGINES.map(kind => ({ value: kind, icon: <EngineIcon engine={kind} className="size-4" />, label: !enginesKnown || engineInfo(kind)?.available ? ENGINE_LABEL[kind] : `${ENGINE_LABEL[kind]} (not installed)` }))} />
          </Row>
          <Row label="Role" description={role === 'lead' ? 'Leads can delegate tasks and track reports.' : undefined}>
            <Select label="Role" value={role} options={ROLES.map(r => ({ value: r.id, label: r.name }))} onChange={pickRole} />
          </Row>
        </Group>

        <Group title="Model and access">
          <Row label="Model" description={notSetUp(models)}>
            <Select
              label="Model"
              value={model}
              searchable={(models?.models.length ?? 0) > 12}
              options={[{ value: '', label: `Default${models?.discovered ? ` (${models.defaultLabel})` : ''}` }, ...(models?.models ?? []).map(m => ({ value: m.value, label: m.label, group: m.group }))]}
              onChange={setModel}
            />
          </Row>
          {efforts.length ? (
            <Row label="Reasoning effort">
              <Select
                label="Reasoning effort"
                value={effort}
                options={[{ value: '', label: `Default${models?.defaultEffort ? ` (${models.defaultEffort})` : ''}` }, ...efforts.map(value => ({ value, label: effortLabel(value, null) }))]}
                onChange={setEffort}
              />
            </Row>
          ) : null}
          <Row label="Access" description={AUTONOMY.find(a => a.value === autonomy)?.hint}>
            <Select label="Access" value={autonomy} options={AUTONOMY.map(a => ({ value: a.value, label: a.label }))} onChange={value => setAutonomy(value as Autonomy)} />
          </Row>
        </Group>

        {noProject && engine !== 'claude' ? null : <Group title="Workspace">
          {noProject ? null : <Row label="Own git worktree" description={!selectedProject?.isGit ? 'Available when the start folder is inside a git repository.' : others.length
            ? `A new branch in its own folder for ${selectedProject.name}, the start folder. ${others.map(p => p.name).join(' and ')} ${others.length === 1 ? 'is' : 'are'} used as ${others.length === 1 ? 'it is' : 'they are'}, in place: changes there land in your own ${others.length === 1 ? 'copy' : 'copies'}.`
            : 'A new branch in its own folder, so it never collides with you or other agents.'}>
            <Toggle label="Own git worktree" on={worktree} disabled={!selectedProject?.isGit} onChange={setWorktree} />
          </Row>}
          {worktree && !noProject ? (
            <Row label="Branch" description="Leave empty for a generated name.">
              <input value={branch} onChange={e => setBranch(e.target.value)} onKeyDown={onSubmitKey} placeholder={`agent/${name.trim().toLowerCase() || 'name'}-xxxx`} className={`${INPUT} w-52`} />
            </Row>
          ) : null}
          {engine === 'claude' ? (
            <Row label="Load my MCP servers" description="Off by default: they can add many tokens to every session. Team comms tools are always on.">
              <Toggle label="Load my MCP servers" on={useMcp} onChange={setUseMcp} />
            </Row>
          ) : null}
        </Group>}

        <Group title="Soul" description="Who this agent is and how it works. Saved as soul.md in its own folder; only you edit it.">
          <div className="p-3"><textarea value={instructions} maxLength={SOUL_MAX} onChange={e => setInstructions(e.target.value)} onKeyDown={onSubmitKey} rows={4} className={TEXTAREA} placeholder="Anything this agent should always keep in mind" /></div>
        </Group>

        <Group title="First task" description="Optional. The agent starts on it right away.">
          <div className="p-3"><textarea value={task} onChange={e => setTask(e.target.value)} onKeyDown={onSubmitKey} rows={3} className={TEXTAREA} placeholder="What should it work on?" /></div>
        </Group>
      </div>
    </Modal>
  );
}
